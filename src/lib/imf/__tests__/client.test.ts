// getImfPpp: the KV snapshot on Workers, else the IMF with in-memory caching,
// shared in-flight requests and failure caching. fetch is stubbed and the KV
// binding mocked (never the live API).
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

const kvRef: { current: { get: ReturnType<typeof vi.fn>; put: ReturnType<typeof vi.fn> } | null } = { current: null };
vi.mock('@/lib/exchange-rates/kv', () => ({ ratesKv: () => kvRef.current }));

import { getImfPpp, resetImfCacheForTests, IMF_FAILURE_CACHE_MS, IMF_MIN_REFRESH_INTERVAL_MS, IMF_SNAPSHOT_MAX_AGE_MS } from '../client';
import { IMF_SNAPSHOT_KV_KEY, type ImfPppSnapshot } from '../pppex';

const NOW = new Date('2026-12-12T00:00:00Z');
const body = (tr: number) => JSON.stringify({ values: { PPPEX: { USA: { '2026': 1 }, TUR: { '2026': tr } } } });
let fetchMock: ReturnType<typeof vi.fn>;

function snapshot(fetchedAt: Date, tr = 20): ImfPppSnapshot {
  return { source: 'imf-weo', figures: { US: { factor: 1, year: 2026 }, TR: { factor: tr, year: 2026 } }, fetchedAt: fetchedAt.toISOString() };
}
function kvWith(data: ImfPppSnapshot | null) {
  kvRef.current = {
    get: vi.fn(async (key: string) => (key === IMF_SNAPSHOT_KV_KEY && data ? JSON.stringify(data) : null)),
    put: vi.fn(),
  };
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
  resetImfCacheForTests();
  kvRef.current = null;
  fetchMock = vi.fn(async () => new Response(body(21)));
  vi.stubGlobal('fetch', fetchMock);
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('getImfPpp on Node (no KV)', () => {
  it('shares one in-flight request and caches the result', async () => {
    const [a, b] = await Promise.all([getImfPpp(), getImfPpp()]);
    expect(a).toBe(b);
    expect(a.figures.TR).toEqual({ factor: 21, year: 2026 });
    await getImfPpp();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('remembers a failure for 5 minutes (same error, no new request), then tries again', async () => {
    fetchMock.mockResolvedValue(new Response('down', { status: 503 }));
    await expect(getImfPpp()).rejects.toThrow(/503/);
    await expect(getImfPpp()).rejects.toThrow(/503/);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    vi.setSystemTime(NOW.getTime() + IMF_FAILURE_CACHE_MS);
    fetchMock.mockResolvedValue(new Response(body(22)));
    expect((await getImfPpp()).figures.TR.factor).toBe(22);
  });

  it('a failed refresh keeps serving the last good data', async () => {
    await getImfPpp();
    vi.setSystemTime(NOW.getTime() + 25 * 60 * 60 * 1000);
    fetchMock.mockRejectedValue(new TypeError('network down'));
    expect((await getImfPpp()).figures.TR.factor).toBe(21);
  });

  it('honours a forced refresh at most once per 10 minutes', async () => {
    await getImfPpp();
    await getImfPpp(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    vi.setSystemTime(NOW.getTime() + IMF_MIN_REFRESH_INTERVAL_MS);
    await getImfPpp(true);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});

describe('getImfPpp on Workers (KV snapshot)', () => {
  it('serves a fresh snapshot without calling the IMF', async () => {
    kvWith(snapshot(new Date(NOW.getTime() - 60 * 60 * 1000), 19));
    expect((await getImfPpp()).figures.TR.factor).toBe(19);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('an old snapshot (cron failing) triggers one IMF fetch; if that fails, the old snapshot is still used', async () => {
    kvWith(snapshot(new Date(NOW.getTime() - IMF_SNAPSHOT_MAX_AGE_MS - 1), 18));
    fetchMock.mockRejectedValue(new TypeError('network down'));
    expect((await getImfPpp()).figures.TR.factor).toBe(18);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('with no snapshot, fetches the IMF like on Node', async () => {
    kvWith(null);
    expect((await getImfPpp()).figures.TR.factor).toBe(21);
    expect(kvRef.current!.put).not.toHaveBeenCalled();
  });
});
