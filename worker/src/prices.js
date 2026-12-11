/**
 * Nightly prices — scraped from the official website's availability calendar.
 *
 * seasky-apartments.com (WordPress + WPRentals theme) renders ~12 months of
 * nightly prices into its homepage HTML:
 *
 *   <td class="calendar-free" data-curent-date="1796083200">1
 *     <div class="wprentals_front_calendar_price" 1796083200/0/2>180 €</div></td>
 *
 * `data-curent-date` (sic) is a Unix timestamp (seconds) at UTC midnight of
 * the night's date. The price text is "<amount> <currency symbol>".
 * The website is the source of truth for direct-booking prices, so we sync
 * it hourly together with the iCal feeds and store it in D1.
 */

export const DEFAULT_PRICE_SOURCE = 'https://seasky-apartments.com/';

const CURRENCY_SYMBOLS = { '€': 'EUR', '$': 'USD', '£': 'GBP', 'лв': 'BGN', 'лв.': 'BGN' };

/**
 * Parse WPRentals calendar HTML → [{ date: 'YYYY-MM-DD', price: Number, currency: 'EUR' }]
 * Exported separately so it can be unit-tested and reused by the Node server.
 */
export function parsePriceHtml(html) {
  const out = new Map();
  const re = /data-curent-date="(\d+)"[^>]*>[\s\S]{0,40}?<div class="wprentals_front_calendar_price"[^>]*>([^<]*)</g;
  let m;
  while ((m = re.exec(html))) {
    const ts = parseInt(m[1], 10);
    const text = m[2].replace(/&nbsp;|\s+/g, ' ').trim();
    const num = text.match(/(\d[\d.,\s]*)/);
    if (!ts || !num) continue;
    const price = parseFloat(num[1].replace(/[\s,]/g, ''));
    if (!isFinite(price) || price <= 0) continue;
    const sym = text.replace(num[1], '').trim();
    const date = new Date(ts * 1000).toISOString().slice(0, 10);
    out.set(date, { date, price, currency: CURRENCY_SYMBOLS[sym] || sym || 'EUR' });
  }
  return [...out.values()].sort((a, b) => a.date.localeCompare(b.date));
}

export async function ensurePriceSchema(d1) {
  await d1.prepare(`CREATE TABLE IF NOT EXISTS daily_prices (
    date        TEXT PRIMARY KEY,
    price       REAL NOT NULL,
    currency    TEXT NOT NULL DEFAULT 'EUR',
    source      TEXT NOT NULL DEFAULT 'official',
    updated_at  DATETIME DEFAULT CURRENT_TIMESTAMP
  )`).run();
}

async function getSourceUrl(d1) {
  const row = await d1.prepare(`SELECT value FROM config WHERE key = 'PRICE_SOURCE_URL'`).first();
  if (row?.value) return row.value;
  const official = await d1.prepare(`SELECT value FROM config WHERE key = 'LINK_OFFICIAL'`).first();
  return official?.value || DEFAULT_PRICE_SOURCE;
}

/** Fetch the official site, parse prices and upsert them into D1. */
export async function syncPrices(d1) {
  await ensurePriceSchema(d1);
  const url = await getSourceUrl(d1);
  const res = await fetch(url, {
    headers: { 'User-Agent': 'SeaSkyDashboard/1.0 price-sync', 'Accept': 'text/html' },
    cf: { cacheTtl: 0 },
  });
  if (!res.ok) throw new Error(`Price source HTTP ${res.status}`);
  const prices = parsePriceHtml(await res.text());
  if (prices.length === 0) throw new Error('No prices found on price source page');

  const stmt = d1.prepare(`INSERT INTO daily_prices (date, price, currency, source, updated_at)
    VALUES (?, ?, ?, 'official', CURRENT_TIMESTAMP)
    ON CONFLICT(date) DO UPDATE SET price = excluded.price, currency = excluded.currency,
      source = excluded.source, updated_at = CURRENT_TIMESTAMP`);
  await d1.batch(prices.map(p => stmt.bind(p.date, p.price, p.currency)));
  // Drop history older than ~13 months to keep the table small
  await d1.prepare(`DELETE FROM daily_prices WHERE date < date('now', '-400 days')`).run();

  const lastSync = new Date().toISOString();
  await d1.prepare(`INSERT INTO config (key, value, is_public, updated_at) VALUES ('_LAST_PRICE_SYNC', ?, 0, CURRENT_TIMESTAMP)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = CURRENT_TIMESTAMP`).bind(lastSync).run();

  return { count: prices.length, from: prices[0].date, to: prices[prices.length - 1].date, lastSync };
}

/** Public shape: { currency, lastSync, prices: { 'YYYY-MM-DD': 180, ... } } */
export async function getPrices(d1) {
  await ensurePriceSchema(d1);
  const { results } = await d1.prepare(
    `SELECT date, price, currency FROM daily_prices WHERE date >= date('now', '-60 days') ORDER BY date`
  ).all();
  const last = await d1.prepare(`SELECT value FROM config WHERE key = '_LAST_PRICE_SYNC'`).first();
  const prices = {};
  for (const r of results) prices[r.date] = r.price;
  return { currency: results[0]?.currency || 'EUR', lastSync: last?.value || null, prices };
}
