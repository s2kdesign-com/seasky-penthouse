'use strict';
/**
 * Nightly prices for the local Express server and the static export.
 * Reuses the parser from worker/src/prices.js (ESM) so both runtimes read
 * the official website calendar the same way. Kept in memory — like the
 * iCal cache in calendarService — and refreshed by the hourly cron.
 */
const path = require('path');
const { pathToFileURL } = require('url');

let state = { currency: 'EUR', lastSync: null, prices: {} };
let parserMod;

async function parser() {
  if (!parserMod) {
    const file = path.join(__dirname, '..', 'worker', 'src', 'prices.js');
    parserMod = await import(pathToFileURL(file).href);
  }
  return parserMod;
}

async function syncPrices(sourceUrl) {
  const { parsePriceHtml, DEFAULT_PRICE_SOURCE } = await parser();
  const res = await fetch(sourceUrl || DEFAULT_PRICE_SOURCE, {
    headers: { 'User-Agent': 'SeaSkyDashboard/1.0 price-sync' },
  });
  if (!res.ok) throw new Error(`Price source HTTP ${res.status}`);
  const list = parsePriceHtml(await res.text());
  if (!list.length) throw new Error('No prices found on price source page');
  const prices = {};
  for (const p of list) prices[p.date] = p.price;
  state = { currency: list[0].currency, lastSync: new Date().toISOString(), prices };
  return { count: list.length, from: list[0].date, to: list[list.length - 1].date, lastSync: state.lastSync };
}

function getPrices() { return state; }

module.exports = { syncPrices, getPrices };
