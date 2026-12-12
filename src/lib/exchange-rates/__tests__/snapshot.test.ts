// The daily exchange-rate snapshot: the cron writes it to KV with the
// operator key; requests read it. fetch is stubbed and KV is an in-memory fake.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { readRatesSnapshot, refreshRatesSnapshot, SNAPSHOT_KV_KEY, type RatesKv } from '../snapshot';

function fakeKv(initial: Record<string, string> = {}): RatesKv & { data: Map<string, string>; get: ReturnType<typeof vi.fn>; put: ReturnType<typeof vi.fn> } {
  const data = new Map(Object.entries(initial));
  return {
    data,
    get: vi.fn(async (key: string) => data.get(key) ?? null),
    put: vi.fn(async (key: string, value: string) => {
      data.set(key, value);
    }),
  };
}

const NOW = new Date('2030-06-01T00:00:00Z');
const ratesBody = () => new Response(JSON.stringify({ disclaimer: '', license: '', timestamp: 1_900_000_000, base: 'USD', rates: { USD: 1, EUR: 0.9 } }));
let fetchMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
  fetchMock = vi.fn(async () => ratesBody());
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('refreshRatesSnapshot (the Cron Trigger)', () => {
  it('fetches with the operator key and writes one snapshot to KV', async () => {
    const kv = fakeKv();
    await refreshRatesSnapshot({ OPEN_EXCHANGE_RATES_APP_ID: 'operatorkey0000', EXCHANGE_RATES: kv });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const url = new URL(String(fetchMock.mock.calls[0][0]));
    expect(url.origin + url.pathname).toBe('https://openexchangerates.org/api/latest.json');
    expect(url.searchParams.get('app_id')).toBe('operatorkey0000');
    expect((fetchMock.mock.calls[0][1] as RequestInit).signal).toBeInstanceOf(AbortSignal);
    expect(kv.put).toHaveBeenCalledTimes(1);
    expect(JSON.parse(kv.data.get(SNAPSHOT_KV_KEY)!)).toEqual({
      base: 'USD',
      rates: { USD: 1, EUR: 0.9 },
      timestamp: 1_900_000_000,
      fetchedAt: NOW.toISOString(),
    });
    // Public rates only: nothing about the key goes to KV
    expect(kv.data.get(SNAPSHOT_KV_KEY)).not.toContain('operatorkey0000');
  });

  it('fails (and keeps the previous snapshot) when the fetch fails, without passing the error body on', async () => {
    const kv = fakeKv({ [SNAPSHOT_KV_KEY]: 'previous' });
    fetchMock.mockResolvedValue(new Response('{"description":"secret detail"}', { status: 401 }));
    const error = await refreshRatesSnapshot({ OPEN_EXCHANGE_RATES_APP_ID: 'operatorkey0000', EXCHANGE_RATES: kv }).catch((e: Error) => e);
    expect(String(error)).toContain('Open Exchange Rates API error: 401');
    expect(String(error)).not.toContain('secret detail');
    expect(kv.put).not.toHaveBeenCalled();
    expect(kv.data.get(SNAPSHOT_KV_KEY)).toBe('previous');
  });

  it('refuses an unexpected response instead of writing it', async () => {
    const kv = fakeKv();
    fetchMock.mockResolvedValue(new Response(JSON.stringify({ base: 'USD', rates: { EUR: 'x' }, timestamp: 1 })));
    await expect(refreshRatesSnapshot({ OPEN_EXCHANGE_RATES_APP_ID: 'operatorkey0000', EXCHANGE_RATES: kv })).rejects.toThrow(/unexpected response/);
    expect(kv.put).not.toHaveBeenCalled();
  });

  it('fails without contacting anyone when the key or the binding is missing', async () => {
    await expect(refreshRatesSnapshot({ EXCHANGE_RATES: fakeKv() })).rejects.toThrow(/OPEN_EXCHANGE_RATES_APP_ID/);
    await expect(refreshRatesSnapshot({ OPEN_EXCHANGE_RATES_APP_ID: 'operatorkey0000' })).rejects.toThrow(/EXCHANGE_RATES KV binding/);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('readRatesSnapshot', () => {
  it('reads what the cron wrote, and null for nothing or garbage', async () => {
    const kv = fakeKv();
    await refreshRatesSnapshot({ OPEN_EXCHANGE_RATES_APP_ID: 'operatorkey0000', EXCHANGE_RATES: kv });
    await expect(readRatesSnapshot(kv)).resolves.toMatchObject({ base: 'USD', rates: { EUR: 0.9 } });
    await expect(readRatesSnapshot(fakeKv())).resolves.toBeNull();
    await expect(readRatesSnapshot(fakeKv({ [SNAPSHOT_KV_KEY]: 'not json' }))).resolves.toBeNull();
    await expect(readRatesSnapshot(fakeKv({ [SNAPSHOT_KV_KEY]: '{"base":"USD"}' }))).resolves.toBeNull();
    const failing = fakeKv();
    failing.get.mockRejectedValue(new Error('kv down'));
    await expect(readRatesSnapshot(failing)).resolves.toBeNull();
  });
});
