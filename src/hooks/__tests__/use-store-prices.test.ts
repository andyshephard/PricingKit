import { describe, it, expect, vi, beforeEach } from 'vitest';

let switchedOn = false;
const setOn = vi.fn();
vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>();
  return { ...actual, useState: () => [switchedOn, setOn] };
});
const useQuery = vi.fn();
vi.mock('@tanstack/react-query', () => ({ useQuery: (options: unknown) => useQuery(options) }));
const apiFetch = vi.fn();
vi.mock('@/lib/web/client', () => ({ apiFetch: (...args: unknown[]) => apiFetch(...args) }));

const { useStorePriceColumn, staleAnchorReason } = await import('../use-store-prices');

const PATH = '/api/region-currencies?price=USD%204.99&region=US';

beforeEach(() => {
  switchedOn = false;
  useQuery.mockReset();
  useQuery.mockReturnValue({ data: undefined, error: null, isFetching: false });
  apiFetch.mockReset();
});

describe('useStorePriceColumn (PRI-267)', () => {
  it('switched off: the read is not enabled, so a normal review sends no request', () => {
    const { column, table } = useStorePriceColumn(PATH, 'com.example.app', 'Google Play', 'none');
    expect(useQuery.mock.calls[0][0]).toMatchObject({ enabled: false, queryKey: ['store-prices', 'com.example.app', PATH, ''] });
    expect(column).toMatchObject({ on: false, loading: false, store: 'Google Play' });
    expect(column.message).toBeUndefined();
    expect(table).toBeNull();
    column.onToggle(true);
    expect(setOn).toHaveBeenCalledWith(true);
  });

  it('switched on: reads the path once through apiFetch, and hands the table on', async () => {
    switchedOn = true;
    const result = { storePrices: { store: 'google-play', anchor: { territory: 'US', currency: 'USD', price: '4.99' }, readAt: 'x', prices: {} } };
    useQuery.mockReturnValue({ data: result, error: null, isFetching: false });
    const { column, table } = useStorePriceColumn(PATH, 'com.example.app', 'Google Play', 'none');
    const options = useQuery.mock.calls[0][0] as { enabled: boolean; queryFn: () => Promise<unknown> };
    expect(options.enabled).toBe(true);
    expect(table).toBe(result.storePrices);
    expect(column.message).toBeUndefined();
    apiFetch.mockResolvedValue({ ok: true, json: async () => result });
    expect(await options.queryFn()).toEqual(result);
    expect(apiFetch).toHaveBeenCalledWith(PATH);
  });

  it('no path, no app, a refused read or a reason: never enabled without both, and the reason is shown', async () => {
    switchedOn = true;
    expect(useStorePriceColumn(null, 'com.example.app', 'App Store', 'GB has no current price to convert').column.message).toBe('GB has no current price to convert');
    expect((useQuery.mock.calls.at(-1)![0] as { enabled: boolean }).enabled).toBe(false);
    useStorePriceColumn(PATH, null, 'App Store', 'x');
    expect((useQuery.mock.calls.at(-1)![0] as { enabled: boolean }).enabled).toBe(false);

    useQuery.mockReturnValue({ data: undefined, error: new Error('Google Play refused the region currency read'), isFetching: false });
    expect(useStorePriceColumn(PATH, 'a', 'Google Play', 'x').column.message).toBe('Google Play refused the region currency read');
    useQuery.mockReturnValue({ data: { storePrices: null, reason: 'GB has no price' }, error: null, isFetching: false });
    expect(useStorePriceColumn(PATH, 'a', 'Google Play', 'x').column.message).toBe('No store figures: GB has no price');

    const options = useQuery.mock.calls.at(-1)![0] as { queryFn: () => Promise<unknown> };
    apiFetch.mockResolvedValue({ ok: false, json: async () => ({ error: 'slow down' }) });
    await expect(options.queryFn()).rejects.toThrow('slow down');
  });

  it("App Store (PRI-282): the current base price is part of the cache key, so a changed base price reads again", () => {
    const APPLE = '/api/apple/products/coins_100/store-rates?anchor=base';
    useStorePriceColumn(APPLE, 'com.example.app', 'App Store', 'x', { territory: 'US', currency: 'USD', price: '4.99' });
    useStorePriceColumn(APPLE, 'com.example.app', 'App Store', 'x', { territory: 'US', currency: 'USD', price: '5.99' });
    const keys = useQuery.mock.calls.map((c) => (c[0] as { queryKey: unknown[] }).queryKey);
    expect(keys[0]).toEqual(['store-prices', 'com.example.app', APPLE, 'US:USD 4.99']);
    expect(keys[1]).toEqual(['store-prices', 'com.example.app', APPLE, 'US:USD 5.99']);
  });

  it('App Store (PRI-283): an answer converted from another base price is an error, never cached data, so the next switch-on reads again', async () => {
    switchedOn = true;
    const storePrices = { store: 'app-store', anchor: { territory: 'US', currency: 'USD', price: '4.99' }, readAt: 'x', prices: { GB: { currency: 'GBP', price: '3.99' } } };
    apiFetch.mockResolvedValue({ ok: true, json: async () => ({ storePrices }) });
    useStorePriceColumn('/p', 'a', 'App Store', 'x', { territory: 'US', currency: 'USD', price: '4.990' });
    const fresh = useQuery.mock.calls.at(-1)![0] as { queryFn: () => Promise<unknown>; retry: boolean };
    expect(await fresh.queryFn()).toEqual({ storePrices });

    useStorePriceColumn('/p', 'a', 'App Store', 'x', { territory: 'US', currency: 'USD', price: '5.99' });
    const stale = useQuery.mock.calls.at(-1)![0] as { queryFn: () => Promise<unknown>; retry: boolean };
    await expect(stale.queryFn()).rejects.toThrow('No store figures: the store converted US USD 4.99, not the current USD 5.99; try again shortly');
    expect(stale.retry).toBe(false);

    useQuery.mockReturnValue({ data: undefined, error: new Error('No store figures: the store converted US USD 4.99, not the current USD 5.99; try again shortly'), isFetching: false });
    const shown = useStorePriceColumn('/p', 'a', 'App Store', 'x', { territory: 'US', currency: 'USD', price: '5.99' });
    expect(shown.table).toBeNull();
    expect(shown.column.message).toMatch(/^No store figures: the store converted/);
  });

  it('staleAnchorReason: compared only for the same territory, never without an anchor', () => {
    const table = { store: 'app-store' as const, anchor: { territory: 'US', currency: 'USD', price: '4.99' }, readAt: 'x', prices: {} };
    expect(staleAnchorReason(table, null)).toBeNull();
    expect(staleAnchorReason(table, { territory: 'GB', currency: 'GBP', price: '3.99' })).toBeNull();
    expect(staleAnchorReason(table, { territory: 'US', currency: 'EUR', price: '4.99' })).toMatch(/not the current EUR 4.99/);
  });
});
