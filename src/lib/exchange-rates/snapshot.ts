// The daily exchange-rate snapshot (Cloudflare Workers).
//
// A Cron Trigger (wrangler.jsonc `triggers.crons`, handled by `scheduled` in
// cloudflare-worker.ts) fetches the latest rates once a day with the
// operator's key (OPEN_EXCHANGE_RATES_APP_ID) and writes them to the
// EXCHANGE_RATES KV namespace. Requests normally only read that snapshot; if
// it is missing or more than SNAPSHOT_MAX_AGE_MS old, client.ts fetches once
// with the operator key (shared, cached 6 hours). KV holds public
// rates only, never user data. On Node (`npm start`) there is no KV and the
// client's memory/disk cache is used instead (see client.ts).

/** Open Exchange Rates API: https://docs.openexchangerates.org/ */
const API_BASE_URL = 'https://openexchangerates.org/api';
/** Upstream request timeout */
export const FETCH_TIMEOUT_MS = 10_000;

/** KV binding name (wrangler.jsonc `kv_namespaces`) */
export const EXCHANGE_RATES_KV_BINDING = 'EXCHANGE_RATES';
/** The one KV key the snapshot lives under */
export const SNAPSHOT_KV_KEY = 'exchange-rates/latest/v1';
/**
 * A snapshot older than this is treated like a missing one (the cron failed
 * for more than a day): requests fall back to the operator-key fetch, and use
 * the old snapshot only if that fails too. The cron runs daily, so a healthy
 * snapshot is at most about 24 hours old.
 */
export const SNAPSHOT_MAX_AGE_MS = 36 * 60 * 60 * 1000;

export interface ExchangeRatesData {
  base: string;
  rates: Record<string, number>;
  /** Open Exchange Rates' own timestamp (seconds): when the rates were published */
  timestamp: number;
  /** When PricingKit fetched them (ISO) */
  fetchedAt: string;
}

/** The parts of a KV namespace binding used here */
export interface RatesKv {
  get(key: string, type: 'text'): Promise<string | null>;
  put(key: string, value: string): Promise<void>;
}

/** What the scheduled handler needs from the Worker's env */
export interface SnapshotEnv {
  OPEN_EXCHANGE_RATES_APP_ID?: string;
  EXCHANGE_RATES?: RatesKv;
}

export function isRatesData(value: unknown): value is ExchangeRatesData {
  if (typeof value !== 'object' || value === null) return false;
  const v = value as Record<string, unknown>;
  if (typeof v.base !== 'string' || typeof v.fetchedAt !== 'string' || typeof v.timestamp !== 'number') return false;
  if (typeof v.rates !== 'object' || v.rates === null || Array.isArray(v.rates)) return false;
  return Object.values(v.rates).every((rate) => typeof rate === 'number' && Number.isFinite(rate));
}

/** Rates were fetched less than `maxAgeMs` ago */
export function isFresh(data: ExchangeRatesData, maxAgeMs: number, now = Date.now()): boolean {
  const age = now - new Date(data.fetchedAt).getTime();
  return age >= 0 && age < maxAgeMs;
}

/**
 * One request to Open Exchange Rates with the operator's key. An error body is
 * never passed on (it may echo request details, the key included).
 */
export async function fetchOpenExchangeRates(apiKey: string): Promise<ExchangeRatesData> {
  const response = await fetch(`${API_BASE_URL}/latest.json?app_id=${encodeURIComponent(apiKey)}`, {
    headers: { Accept: 'application/json' },
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    throw new Error(`Open Exchange Rates API error: ${response.status}`);
  }
  const body = (await response.json()) as { base?: unknown; rates?: unknown; timestamp?: unknown };
  const data = { base: body.base, rates: body.rates, timestamp: body.timestamp, fetchedAt: new Date().toISOString() };
  if (!isRatesData(data)) throw new Error('Open Exchange Rates API error: unexpected response');
  return data;
}

/** The snapshot in KV, or null when there is none or it doesn't parse */
export async function readRatesSnapshot(kv: RatesKv): Promise<ExchangeRatesData | null> {
  try {
    const text = await kv.get(SNAPSHOT_KV_KEY, 'text');
    if (!text) return null;
    const data: unknown = JSON.parse(text);
    return isRatesData(data) ? data : null;
  } catch {
    return null;
  }
}

/**
 * The Cron Trigger's job: fetch the latest rates with the operator key and
 * write them to KV. Throws (so the cron run is marked failed in Cloudflare's
 * dashboard) when the key or the binding is missing or the fetch fails; the
 * previous snapshot is then left as it was.
 */
export async function refreshRatesSnapshot(env: SnapshotEnv): Promise<ExchangeRatesData> {
  const kv = env.EXCHANGE_RATES;
  if (!kv) throw new Error(`No ${EXCHANGE_RATES_KV_BINDING} KV binding: add it to wrangler.jsonc (kv_namespaces).`);
  const apiKey = env.OPEN_EXCHANGE_RATES_APP_ID;
  if (!apiKey) throw new Error('No OPEN_EXCHANGE_RATES_APP_ID: set it as a Worker secret.');
  const data = await fetchOpenExchangeRates(apiKey);
  await kv.put(SNAPSHOT_KV_KEY, JSON.stringify(data));
  return data;
}
