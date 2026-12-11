/**
 * Nightly prices — read from the Smoobu API. Smoobu is the channel manager and
 * the source of truth for rates (it pushes them to Booking.com, Airbnb, HomeToGo).
 *
 *   GET https://login.smoobu.com/api/rates?apartments[]=ID&start_date=…&end_date=…
 *   → { data: { "<ID>": { "2027-05-06": { price: 1000, min_length_of_stay: 2, available: 1 } } } }
 *
 * Credentials (never committed):
 *   SMOOBU_API_KEY      — required
 *   SMOOBU_API_SECRET   — required for HMAC auth (Smoobu's legacy `Api-Key`
 *                         header was sunset on 2026-10-31)
 *   SMOOBU_APARTMENT_ID — optional; auto-detected from /api/apartments
 * Worker: Cloudflare Worker secrets (env), falling back to private D1 config keys.
 * Node (local server / static export): process.env.
 *
 * Uses only Web Crypto + fetch, so the same module runs in Workers and Node 20+.
 */

export const SMOOBU_BASE = 'https://login.smoobu.com';
const SYNC_DAYS_BACK  = 7;
const SYNC_DAYS_AHEAD = 548;   // ~18 months
const CHUNK_DAYS      = 90;

// ─── Smoobu client (HMAC-SHA256 request signing) ─────────────────────────────

const EMPTY_SHA256 = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';

function rfc3986(str) {
  return encodeURIComponent(str).replace(/[!'()*]/g, c => '%' + c.charCodeAt(0).toString(16).toUpperCase());
}

/** Query string with keys sorted alphabetically and RFC 3986 encoding — the
 *  same string is signed and sent, so the two can never disagree. */
export function canonicalQuery(params) {
  return Object.keys(params).sort()
    .flatMap(k => [].concat(params[k]).map(v => `${rfc3986(k)}=${rfc3986(String(v))}`))
    .join('&');
}

function base64(buf) {
  let s = '';
  for (const b of new Uint8Array(buf)) s += String.fromCharCode(b);
  return btoa(s);
}

/** Canonical string: METHOD \n path \n query \n timestamp \n nonce \n sha256(body) \n apiKey */
export async function signRequest({ method, path, query, apiKey, apiSecret, timestamp, nonce }) {
  const canonical = [method, path, query, timestamp, nonce, EMPTY_SHA256, apiKey].join('\n');
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(apiSecret),
    { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return base64(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(canonical)));
}

async function smoobuGet(creds, path, params = {}) {
  const query = canonicalQuery(params);
  const headers = { 'Accept': 'application/json', 'Cache-Control': 'no-cache' };
  if (creds.apiSecret) {
    const timestamp = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
    const nonce = crypto.randomUUID();
    headers['X-API-Key']   = creds.apiKey;
    headers['X-Timestamp'] = timestamp;
    headers['X-Nonce']     = nonce;
    headers['X-Signature'] = await signRequest({ method: 'GET', path, query, apiKey: creds.apiKey, apiSecret: creds.apiSecret, timestamp, nonce });
  } else {
    headers['Api-Key'] = creds.apiKey;   // legacy auth (Smoobu may reject it after 2026-10-31)
  }
  const res = await fetch(`${SMOOBU_BASE}${path}${query ? '?' + query : ''}`, { headers });
  if (!res.ok) {
    const body = (await res.text()).replace(/\s+/g, ' ').slice(0, 200);
    const hint = res.status === 401 ? ` — ${credHint(creds)}` : '';
    throw new Error(`Smoobu ${path} HTTP ${res.status}${body ? ': ' + body : ''}${hint}`);
  }
  return res.json();
}

/** Safe fingerprint for debugging 401s — never reveals the secret or full key */
function credHint(c) {
  const k = c.apiKey || '', d = c._diag || {};
  return `key …${k.slice(-4)} (${k.length} chars, ${/^usr_live_/.test(k) ? 'usr_live_ prefix' : 'unexpected prefix'}), `
    + `secret ${(c.apiSecret || '').length} chars, auth=${c.apiSecret ? 'HMAC' : 'legacy'}`
    + (d.trimmed ? `, whitespace was trimmed from: ${d.trimmed}` : '')
    + `, worker clock ${new Date().toISOString()}`;
}

/** Trim pasted credentials (a stray space/newline breaks the HMAC signature) */
export function cleanCreds(raw) {
  const trimmed = [];
  const clean = {};
  for (const [k, v] of Object.entries(raw)) {
    const s = v == null ? '' : String(v);
    const t = s.replace(/^[\s"']+|[\s"']+$/g, '');
    if (t !== s) trimmed.push(k);
    clean[k] = t;
  }
  clean._diag = { trimmed: trimmed.join(', ') };
  return clean;
}

// ─── Core sync (runtime-independent) ─────────────────────────────────────────

function isoDate(d) { return d.toISOString().slice(0, 10); }
function addDays(d, n) { const x = new Date(d); x.setUTCDate(x.getUTCDate() + n); return x; }

/** → { apartmentId, currency, rates: [{ date, price, minStay, available }] } */
export async function fetchSmoobuRates(rawCreds) {
  const creds = cleanCreds(rawCreds || {});
  if (!creds.apiKey) throw new Error('Smoobu API credentials not configured (SMOOBU_API_KEY / SMOOBU_API_SECRET)');

  let apartmentId = creds.apartmentId;
  if (!apartmentId) {
    const list = (await smoobuGet(creds, '/api/apartments')).apartments || [];
    if (!list.length) throw new Error('Smoobu account has no apartments');
    apartmentId = (list.find(a => /sea\s*sky/i.test(a.name)) || list[0]).id;
  }
  apartmentId = String(apartmentId);

  let currency = 'EUR';
  try {
    const detail = await smoobuGet(creds, `/api/apartments/${apartmentId}`);
    if (detail?.currency) currency = detail.currency;
  } catch (_) { /* currency is cosmetic — keep EUR */ }

  const today = new Date(new Date().toISOString().slice(0, 10) + 'T00:00:00Z');
  const rates = [];
  for (let from = -SYNC_DAYS_BACK; from < SYNC_DAYS_AHEAD; from += CHUNK_DAYS) {
    const json = await smoobuGet(creds, '/api/rates', {
      'apartments[]': apartmentId,
      start_date: isoDate(addDays(today, from)),
      end_date:   isoDate(addDays(today, Math.min(from + CHUNK_DAYS - 1, SYNC_DAYS_AHEAD))),
    });
    for (const [date, r] of Object.entries(json?.data?.[apartmentId] || {})) {
      rates.push({
        date,
        price:     r?.price == null ? null : Number(r.price),
        minStay:   r?.min_length_of_stay == null ? null : Number(r.min_length_of_stay),
        available: r?.available == null ? null : Number(r.available),
      });
    }
  }
  if (!rates.length) throw new Error(`Smoobu returned no rates for apartment ${apartmentId}`);
  rates.sort((a, b) => a.date.localeCompare(b.date));
  return { apartmentId, currency, rates };
}

/** Public JSON shape used by the frontend */
export function toPublicPrices(rates, currency, lastSync) {
  const prices = {}, minStay = {};
  for (const r of rates) {
    if (r.price != null) prices[r.date] = r.price;
    if (r.minStay != null && r.minStay > 1) minStay[r.date] = r.minStay;
  }
  return { source: 'smoobu', currency, lastSync, prices, minStay };
}

// ─── Worker (D1) layer ───────────────────────────────────────────────────────

async function configValue(d1, key) {
  const row = await d1.prepare('SELECT value FROM config WHERE key = ?').bind(key).first();
  return row?.value || null;
}

export async function getWorkerCreds(env) {
  const pick = async k => env?.[k] || await configValue(env.DB, k);
  const apiKey = await pick('SMOOBU_API_KEY');
  if (!apiKey) {
    // Help diagnose misnamed/misplaced secrets — names only, never values
    const seen = Object.keys(env || {}).filter(k => /smoobu|api.?key|secret/i.test(k));
    throw new Error('Smoobu API credentials not configured (SMOOBU_API_KEY / SMOOBU_API_SECRET). '
      + `Worker runtime sees: ${seen.length ? seen.join(', ') : 'no Smoobu variables'}`);
  }
  return {
    apiKey:      await pick('SMOOBU_API_KEY'),
    apiSecret:   await pick('SMOOBU_API_SECRET'),
    apartmentId: await pick('SMOOBU_APARTMENT_ID'),
  };
}

export async function ensurePriceSchema(d1) {
  // v1.8.0 created this table for website-scraped prices (price NOT NULL, no
  // min_stay). That data was wrong, so drop the old shape and start clean.
  const cols = (await d1.prepare('PRAGMA table_info(daily_prices)').all()).results.map(c => c.name);
  if (cols.length && !cols.includes('min_stay')) await d1.prepare('DROP TABLE daily_prices').run();
  await d1.prepare(`CREATE TABLE IF NOT EXISTS daily_prices (
    date        TEXT PRIMARY KEY,
    price       REAL,
    currency    TEXT NOT NULL DEFAULT 'EUR',
    source      TEXT NOT NULL DEFAULT 'smoobu',
    min_stay    INTEGER,
    available   INTEGER,
    updated_at  DATETIME DEFAULT CURRENT_TIMESTAMP
  )`).run();
}

async function setInternal(d1, key, value) {
  await d1.prepare(`INSERT INTO config (key, value, is_public, updated_at) VALUES (?, ?, 0, CURRENT_TIMESTAMP)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = CURRENT_TIMESTAMP`).bind(key, value).run();
}

/** Pull rates from Smoobu and replace the stored prices. */
export async function syncPrices(env) {
  const d1 = env.DB;
  await ensurePriceSchema(d1);
  await setInternal(d1, '_LAST_PRICE_SYNC_ATTEMPT', new Date().toISOString());
  const { apartmentId, currency, rates } = await fetchSmoobuRates(await getWorkerCreds(env));

  const stmt = d1.prepare(`INSERT INTO daily_prices (date, price, currency, source, min_stay, available, updated_at)
    VALUES (?, ?, ?, 'smoobu', ?, ?, CURRENT_TIMESTAMP)
    ON CONFLICT(date) DO UPDATE SET price = excluded.price, currency = excluded.currency, source = excluded.source,
      min_stay = excluded.min_stay, available = excluded.available, updated_at = CURRENT_TIMESTAMP`);
  await d1.batch([
    d1.prepare(`DELETE FROM daily_prices WHERE source != 'smoobu' OR date < date('now', '-60 days')`),
    ...rates.map(r => stmt.bind(r.date, r.price, currency, r.minStay, r.available)),
  ]);

  const lastSync = new Date().toISOString();
  await setInternal(d1, '_LAST_PRICE_SYNC', lastSync);
  return { count: rates.length, from: rates[0].date, to: rates[rates.length - 1].date, apartmentId, currency, lastSync };
}

export async function getPrices(d1) {
  await ensurePriceSchema(d1);
  const { results } = await d1.prepare(
    `SELECT date, price, currency, min_stay AS minStay FROM daily_prices
     WHERE source = 'smoobu' AND date >= date('now', '-60 days') ORDER BY date`
  ).all();
  return toPublicPrices(results, results[0]?.currency || 'EUR', await configValue(d1, '_LAST_PRICE_SYNC'));
}

/** Throttle on-demand syncs so bad credentials don't hammer the Smoobu API */
export async function canAttemptSync(d1, minMinutes = 15) {
  const last = await configValue(d1, '_LAST_PRICE_SYNC_ATTEMPT');
  return !last || Date.now() - Date.parse(last) > minMinutes * 60000;
}
