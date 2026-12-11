'use strict';
/**
 * Nightly prices for the local Express server and the static export.
 * Reuses the Smoobu client from worker/src/prices.js (ESM) so both runtimes
 * read rates the same way. Credentials come from .env / CI secrets:
 *   SMOOBU_API_KEY, SMOOBU_API_SECRET, SMOOBU_APARTMENT_ID (optional)
 * Kept in memory — like the iCal cache in calendarService.
 */
const path = require('path');
const { pathToFileURL } = require('url');

let state = { source: 'smoobu', currency: 'EUR', lastSync: null, prices: {}, minStay: {} };
let mod;

async function lib() {
  if (!mod) mod = await import(pathToFileURL(path.join(__dirname, '..', 'worker', 'src', 'prices.js')).href);
  return mod;
}

function envCreds() {
  return {
    apiKey:      process.env.SMOOBU_API_KEY || '',
    apiSecret:   process.env.SMOOBU_API_SECRET || '',
    apartmentId: process.env.SMOOBU_APARTMENT_ID || '',
  };
}

function hasCreds() { return !!envCreds().apiKey; }

async function syncPrices() {
  const { fetchSmoobuRates, toPublicPrices } = await lib();
  const { apartmentId, currency, rates } = await fetchSmoobuRates(envCreds());
  state = toPublicPrices(rates, currency, new Date().toISOString());
  return { count: rates.length, from: rates[0].date, to: rates[rates.length - 1].date, apartmentId, currency, lastSync: state.lastSync };
}

function getPrices() { return state; }

module.exports = { syncPrices, getPrices, hasCreds };
