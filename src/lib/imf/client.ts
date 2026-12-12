// IMF WEO PPPEX for requests (/api/ppp).
//
// Workers: the daily KV snapshot written by the cron (pppex.ts), read at most
// every 10 minutes per isolate. When it is missing or more than
// IMF_SNAPSHOT_MAX_AGE_MS old (the cron has been failing), or on a forced
// refresh, the IMF is fetched like on Node, and the old snapshot is still used
// if that fails.
// Node: this isolate's memory, cached 24 hours. Concurrent callers share one
// in-flight request; a failure is remembered 5 minutes (cached data, if any,
// is served meanwhile; else the same error); a forced refresh is honoured at
// most once per 10 minutes per instance. The same rules as World Bank PPP.

import { ratesKv } from '@/lib/exchange-rates/kv';
import { fetchImfPppex, readImfSnapshot, type ImfPppSnapshot } from './pppex';

export type { ImfPppSnapshot } from './pppex';

const CACHE_DURATION_MS = 24 * 60 * 60 * 1000;
/** The cron runs daily: an older snapshot means it has been failing */
export const IMF_SNAPSHOT_MAX_AGE_MS = 36 * 60 * 60 * 1000;
export const IMF_FAILURE_CACHE_MS = 5 * 60 * 1000;
export const IMF_MIN_REFRESH_INTERVAL_MS = 10 * 60 * 1000;
const SNAPSHOT_MEMO_MS = 10 * 60 * 1000;

let memoryCache: ImfPppSnapshot | null = null;
let inFlight: Promise<ImfPppSnapshot> | null = null;
let lastFailure: { at: number; error: unknown } | null = null;
let snapshotMemo: { data: ImfPppSnapshot | null; readAt: number } | null = null;

/** Test-only: forget cached data, failures, snapshot reads and in-flight requests */
export function resetImfCacheForTests(): void {
  memoryCache = null;
  inFlight = null;
  lastFailure = null;
  snapshotMemo = null;
}

const ageOf = (data: ImfPppSnapshot): number => Date.now() - Date.parse(data.fetchedAt);

async function kvSnapshot(): Promise<ImfPppSnapshot | null> {
  const kv = ratesKv();
  if (!kv) return null;
  if (snapshotMemo && Date.now() - snapshotMemo.readAt < SNAPSHOT_MEMO_MS) return snapshotMemo.data;
  const data = await readImfSnapshot(kv);
  snapshotMemo = { data, readAt: Date.now() };
  return data;
}

/** IMF PPPEX figures per region (see the file comment for the cache rules) */
export async function getImfPpp(forceRefresh = false): Promise<ImfPppSnapshot> {
  const snapshot = await kvSnapshot();
  if (snapshot && !forceRefresh && ageOf(snapshot) < IMF_SNAPSHOT_MAX_AGE_MS) return snapshot;

  const age = memoryCache ? ageOf(memoryCache) : Infinity;
  const refresh = forceRefresh && age >= IMF_MIN_REFRESH_INTERVAL_MS;
  if (memoryCache && age < CACHE_DURATION_MS && !refresh) return memoryCache;
  const fallback = memoryCache ?? snapshot;
  if (lastFailure && Date.now() - lastFailure.at < IMF_FAILURE_CACHE_MS) {
    if (fallback) return fallback;
    throw lastFailure.error;
  }
  if (!inFlight) {
    inFlight = fetchImfPppex()
      .then((data) => {
        memoryCache = data;
        lastFailure = null;
        return data;
      })
      .finally(() => {
        inFlight = null;
      });
  }
  try {
    return await inFlight;
  } catch (error) {
    if (!lastFailure || Date.now() - lastFailure.at >= IMF_FAILURE_CACHE_MS) {
      console.error('Failed to fetch IMF WEO PPP data:', error);
      lastFailure = { at: Date.now(), error };
    }
    if (fallback) return fallback;
    throw error;
  }
}
