// Exchange rates: the daily KV snapshot on Cloudflare Workers (snapshot.ts),
// else Open Exchange Rates with the operator's key, with caching.
// API Documentation: https://docs.openexchangerates.org/

import { ratesKv } from './kv';
import { fetchOpenExchangeRates, isFresh, isRatesData, readRatesSnapshot, SNAPSHOT_MAX_AGE_MS, type ExchangeRatesData } from './snapshot';

export type { ExchangeRatesData } from './snapshot';

const CACHE_DURATION_MS = 6 * 60 * 60 * 1000; // 6 hours (free tier updates hourly)

export class NoApiKeyError extends Error {
  constructor() {
    super('Live exchange rates are not configured on this server (OPEN_EXCHANGE_RATES_APP_ID).');
    this.name = 'NoApiKeyError';
  }
}

// Caches, from cheapest to slowest: this isolate's memory, the platform's
// shared cache (Cloudflare's Cache API, when there is one), and on Node a
// file in the working directory. Requests that miss share one in-flight
// upstream request, and a failed one is remembered for 5 minutes, so a burst
// of requests or an upstream outage costs the operator's key one request,
// not one per visitor.
let memoryCache: ExchangeRatesData | null = null;
let inFlight: Promise<ExchangeRatesData> | null = null;
let lastFailure: { at: number; error: unknown } | null = null;

/** How long a failed upstream request is remembered (no new request meanwhile) */
export const FAILURE_CACHE_MS = 5 * 60 * 1000;
/** How long a KV snapshot read is kept in this isolate's memory before KV is read again */
export const SNAPSHOT_MEMO_MS = 10 * 60 * 1000;
let snapshotMemo: { data: ExchangeRatesData | null; readAt: number } | null = null;
const SHARED_CACHE_URL = 'https://pricingkit.invalid/cache/exchange-rates/v1';

/** Test-only: forget every cached result, failure and in-flight request */
export function resetExchangeRatesCacheForTests(): void {
  memoryCache = null;
  snapshotMemo = null;
  inFlight = null;
  lastFailure = null;
}

/** The operator's Open Exchange Rates key (OPEN_EXCHANGE_RATES_APP_ID), the only key ever used */
function getApiKey(): string | null {
  return process.env.OPEN_EXCHANGE_RATES_APP_ID || null;
}

/**
 * Load cached exchange rates from disk
 */
async function loadFromDisk(): Promise<ExchangeRatesData | null> {
  try {
    const fs = await import('fs/promises');
    const path = await import('path');
    const cacheFile = path.join(process.cwd(), '.exchange-rates.json');
    const data = JSON.parse(await fs.readFile(cacheFile, 'utf-8'));
    return isRatesData(data) ? data : null;
  } catch {
    return null;
  }
}

/**
 * Save exchange rates to disk cache
 */
async function saveToDisk(data: ExchangeRatesData): Promise<void> {
  try {
    const fs = await import('fs/promises');
    const path = await import('path');
    const cacheFile = path.join(process.cwd(), '.exchange-rates.json');
    await fs.writeFile(cacheFile, JSON.stringify(data, null, 2), 'utf-8');
  } catch {
    // Silently ignore - disk caching not available (e.g. Cloudflare Workers)
  }
}

/** Cloudflare's shared cache (caches.default), or null on Node and in tests */
function sharedCache(): Cache | null {
  try {
    const store = (globalThis as { caches?: { default?: Cache } }).caches?.default;
    return store && typeof store.match === 'function' && typeof store.put === 'function' ? store : null;
  } catch {
    return null;
  }
}

async function loadShared(): Promise<ExchangeRatesData | null> {
  const cache = sharedCache();
  if (!cache) return null;
  try {
    const response = await cache.match(SHARED_CACHE_URL);
    if (!response) return null;
    const data = await response.json();
    return isRatesData(data) ? data : null;
  } catch {
    return null;
  }
}

async function saveShared(data: ExchangeRatesData): Promise<void> {
  const cache = sharedCache();
  if (!cache) return;
  try {
    await cache.put(
      SHARED_CACHE_URL,
      new Response(JSON.stringify(data), { headers: { 'Content-Type': 'application/json', 'Cache-Control': `max-age=${CACHE_DURATION_MS / 1000}` } })
    );
  } catch {
    // best effort
  }
}

/**
 * Check if cached data is still valid
 */
function isCacheValid(data: ExchangeRatesData): boolean {
  return isFresh(data, CACHE_DURATION_MS);
}

/**
 * The daily snapshot from KV (Workers only; null on Node), however old. A
 * read is kept in memory for SNAPSHOT_MEMO_MS, so KV is read at most once
 * per 10 minutes per isolate.
 */
async function snapshot(): Promise<ExchangeRatesData | null> {
  const kv = ratesKv();
  if (!kv) return null;
  if (snapshotMemo && Date.now() - snapshotMemo.readAt < SNAPSHOT_MEMO_MS) return snapshotMemo.data;
  const data = await readRatesSnapshot(kv);
  snapshotMemo = { data, readAt: Date.now() };
  return data;
}

/** The snapshot when it is recent enough (the cron ran in the last SNAPSHOT_MAX_AGE_MS) */
async function freshSnapshot(): Promise<ExchangeRatesData | null> {
  const data = await snapshot();
  return data && isFresh(data, SNAPSHOT_MAX_AGE_MS) ? data : null;
}

/** Fresh data from memory, the shared cache or disk, or null */
async function freshCached(): Promise<ExchangeRatesData | null> {
  if (memoryCache && isCacheValid(memoryCache)) return memoryCache;
  for (const load of [loadShared, loadFromDisk]) {
    const data = await load();
    if (data && isCacheValid(data)) {
      memoryCache = data;
      return data;
    }
  }
  return null;
}

/** The newest data we have, however old */
async function staleCached(): Promise<ExchangeRatesData | null> {
  const candidates = [memoryCache, await snapshot(), memoryCache ? null : await loadShared(), memoryCache ? null : await loadFromDisk()];
  let newest: ExchangeRatesData | null = null;
  for (const data of candidates) {
    if (data && (!newest || new Date(data.fetchedAt).getTime() > new Date(newest.fetchedAt).getTime())) newest = data;
  }
  return newest;
}

/**
 * Fetch latest exchange rates from Open Exchange Rates API
 */
async function fetchFromApi(): Promise<ExchangeRatesData> {
  const apiKey = getApiKey();
  if (!apiKey) throw new NoApiKeyError();
  return fetchOpenExchangeRates(apiKey);
}

async function store(fresh: ExchangeRatesData): Promise<void> {
  memoryCache = fresh;
  await saveShared(fresh);
  await saveToDisk(fresh);
}

/**
 * One upstream request with the operator's key (OPEN_EXCHANGE_RATES_APP_ID).
 * The only fetch whose failure is remembered and whose promise is shared:
 * both describe the operator key, so nothing a visitor sends can affect them.
 */
async function fetchWithOperatorKey(): Promise<ExchangeRatesData> {
  try {
    const fresh = await fetchFromApi();
    lastFailure = null;
    await store(fresh);
    return fresh;
  } catch (error) {
    if (!(error instanceof NoApiKeyError)) lastFailure = { at: Date.now(), error };
    const stale = await staleCached();
    if (stale) {
      console.warn('Using stale exchange rates cache due to API error:', error instanceof Error ? error.message : error);
      return stale;
    }
    throw error;
  }
}

/**
 * Exchange rates: the daily KV snapshot when it is under SNAPSHOT_MAX_AGE_MS
 * old (Workers), else a cache when one is fresh (6 hours), else one request
 * with the operator's key (OPEN_EXCHANGE_RATES_APP_ID): concurrent misses
 * share one upstream request, and after a failure no request is sent for 5
 * minutes (stale data, if any, is served meanwhile; else the same error).
 * Nothing a visitor sends changes where rates come from or forces a refresh.
 */
export async function getExchangeRates(): Promise<ExchangeRatesData> {
  const daily = await freshSnapshot();
  if (daily) return daily;
  const cached = await freshCached();
  if (cached) return cached;

  // A missing key fails without contacting anyone; it isn't cached (a key may be added any moment)
  if (!getApiKey()) {
    const stale = await staleCached();
    if (stale) return stale;
    throw new NoApiKeyError();
  }
  if (lastFailure && Date.now() - lastFailure.at < FAILURE_CACHE_MS) {
    const stale = await staleCached();
    if (stale) return stale;
    throw lastFailure.error;
  }
  if (!inFlight) {
    // A shared request may have completed (and cleared inFlight) while this
    // call was reading the slower caches: use its result, don't go again
    if (memoryCache && isCacheValid(memoryCache)) return memoryCache;
    inFlight = fetchWithOperatorKey().finally(() => {
      inFlight = null;
    });
  }
  return inFlight;
}

/**
 * Get exchange rate for a specific currency (USD to target)
 * Returns null if the currency is not found
 */
export async function getExchangeRateForCurrency(currencyCode: string): Promise<number | null> {
  try {
    const data = await getExchangeRates();
    return data.rates[currencyCode] ?? null;
  } catch {
    return null;
  }
}

/**
 * Get all available currency codes
 */
export async function getAvailableCurrencies(): Promise<string[]> {
  try {
    const data = await getExchangeRates();
    return Object.keys(data.rates).sort();
  } catch {
    return [];
  }
}

/**
 * Check if exchange rates are available (API key is set and we have data)
 */
export async function isExchangeRatesAvailable(): Promise<boolean> {
  const apiKey = getApiKey();
  if (!apiKey) {
    return false;
  }

  try {
    await getExchangeRates();
    return true;
  } catch {
    return false;
  }
}

/**
 * Get cache status information
 */
export async function getCacheStatus(): Promise<{
  hasApiKey: boolean;
  hasCachedData: boolean;
  cacheAge: number | null;
  isValid: boolean;
  currencyCount: number;
}> {
  const apiKey = getApiKey();
  const cachedData = await staleCached();

  return {
    hasApiKey: !!apiKey,
    hasCachedData: !!cachedData,
    cacheAge: cachedData ? Date.now() - new Date(cachedData.fetchedAt).getTime() : null,
    isValid: cachedData ? isCacheValid(cachedData) : false,
    currencyCount: cachedData ? Object.keys(cachedData.rates).length : 0,
  };
}
