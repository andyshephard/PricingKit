import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { NextRequest } from 'next/server';
import { appleHeaders } from '@/app/api/__tests__/helpers';
import { getSupportedAppleTerritories } from '@/lib/apple-connect/territories';

// The real strict reader (listInAppPurchasePriceEntries, appleListAll) runs
// against a mocked appleApiRequest; only the product and base territory
// lookups are stubbed.
const appleApiRequest = vi.fn();
vi.mock('@/lib/apple-connect/client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/apple-connect/client')>();
  return { ...actual, appleApiRequest: (...args: unknown[]) => appleApiRequest(...args) };
});
const getInAppPurchase = vi.fn();
const getBaseTerritoryForProduct = vi.fn();
vi.mock('@/lib/apple-connect', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/apple-connect')>();
  return {
    ...actual,
    getInAppPurchase: (...args: unknown[]) => getInAppPurchase(...args),
    getBaseTerritoryForProduct: (...args: unknown[]) => getBaseTerritoryForProduct(...args),
  };
});

import { GET } from '../route';

type Entry = { territory: string; point: string; price: string; currency: string; startDate?: string; endDate?: string };

/** A page of price entries with relationships and the included price points / territories */
function page(entries: Entry[], next?: string) {
  const included = new Map<string, unknown>();
  for (const e of entries) {
    included.set(`pp:${e.point}`, { type: 'inAppPurchasePricePoints', id: e.point, attributes: { customerPrice: e.price, proceeds: e.price } });
    included.set(`t:${e.territory}`, { type: 'territories', id: e.territory, attributes: { currency: e.currency } });
  }
  return {
    data: entries.map((e, i) => ({
      type: 'inAppPurchasePrices',
      id: `price-${e.point}-${i}`,
      attributes: { startDate: e.startDate ?? null, endDate: e.endDate ?? null },
      relationships: { territory: { data: { type: 'territories', id: e.territory } }, inAppPurchasePricePoint: { data: { type: 'inAppPurchasePricePoints', id: e.point } } },
    })),
    included: [...included.values()],
    links: next ? { next } : {},
  };
}

const NOW = new Date('2026-12-11T12:00:00Z');
const others = getSupportedAppleTerritories().map((t) => t.alpha3).filter((t) => t !== 'USA').slice(0, 174);

function request(format = 'json') {
  return new NextRequest(`http://localhost/api/export?platform=apple&type=inapp&id=com.example.app.coins&format=${format}`, {
    headers: appleHeaders('com.example.app'),
  });
}

beforeEach(() => {
  appleApiRequest.mockReset();
  getInAppPurchase.mockReset();
  getBaseTerritoryForProduct.mockReset();
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
  vi.spyOn(console, 'error').mockImplementation(() => {});
  getInAppPurchase.mockResolvedValue({ id: '123', productId: 'com.example.app.coins' });
  getBaseTerritoryForProduct.mockResolvedValue('USA');
});
afterEach(() => {
  vi.useRealTimers();
});

/** USA 4.99 now, 5.99 from 2027-01-01 (future first, as Apple may order it); 174 territories current + future automatic */
function serveSchedule(automaticOverride?: Entry[]) {
  const manual: Entry[] = [
    { territory: 'USA', point: 'usa-599', price: '5.99', currency: 'USD', startDate: '2027-01-01' },
    { territory: 'USA', point: 'usa-499', price: '4.99', currency: 'USD', endDate: '2027-01-01' },
  ];
  const automatic: Entry[] =
    automaticOverride ??
    others.flatMap((t) => [
      { territory: t, point: `${t}-new`, price: '6', currency: 'XXX', startDate: '2027-01-01' },
      { territory: t, point: `${t}-cur`, price: '5', currency: 'XXX', endDate: '2027-01-01' },
    ]);
  const pages: Entry[][] = [];
  for (let i = 0; i < automatic.length; i += 200) pages.push(automatic.slice(i, i + 200));
  appleApiRequest.mockImplementation(async (_conn: unknown, endpoint: string) => {
    if (endpoint.endsWith('/manualPrices')) return page(manual);
    if (endpoint.endsWith('/automaticPrices')) return page(pages[0] ?? [], pages.length > 1 ? 'https://api.appstoreconnect.apple.com/v1/next?cursor=1' : undefined);
    const cursor = /cursor=(\d+)/.exec(endpoint);
    if (cursor) {
      const n = Number(cursor[1]);
      return page(pages[n], n + 1 < pages.length ? `https://api.appstoreconnect.apple.com/v1/next?cursor=${n + 1}` : undefined);
    }
    throw new Error(`unexpected request ${endpoint}`);
  });
}

describe('/api/export Apple in-app purchase (strict reader)', () => {
  it('reads every page, exports the active price as current and the future one as scheduled', async () => {
    serveSchedule();
    const res = await GET(request());
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.prices).toHaveLength(175);
    const us = json.prices.find((p: { territory: string }) => p.territory === 'US');
    expect(us).toEqual({ territory: 'US', currency: 'USD', amount: '4.99', proceeds: '4.99', scheduled: [{ amount: '5.99', startDate: '2027-01-01', proceeds: '5.99' }] });
    for (const p of json.prices.filter((x: { territory: string }) => x.territory !== 'US')) {
      expect(p.amount).toBe('5');
      expect(p.scheduled).toEqual([{ amount: '6', startDate: '2027-01-01', proceeds: '6' }]);
    }
    // 348 automatic entries: two pages followed through links.next
    expect(appleApiRequest.mock.calls.some(([, endpoint]) => String(endpoint).includes('cursor=1'))).toBe(true);
  });

  it('refuses (502) a territory whose currency Apple did not return, instead of guessing USD', async () => {
    serveSchedule([{ territory: 'FRA', point: 'fra', price: '5', currency: '' }]);
    const res = await GET(request());
    expect(res.status).toBe(502);
    expect((await res.json()).error).toMatch(/FR current: .*has no currency.*Nothing was exported/);
  });

  it('refuses (502) two future prices in one territory rather than picking one', async () => {
    serveSchedule([
      { territory: 'FRA', point: 'fra-cur', price: '5', currency: 'EUR' },
      { territory: 'FRA', point: 'fra-a', price: '6', currency: 'EUR', startDate: '2027-01-01' },
      { territory: 'FRA', point: 'fra-b', price: '7', currency: 'EUR', startDate: '2027-02-01' },
    ]);
    const res = await GET(request('prices-csv'));
    expect(res.status).toBe(502);
    expect((await res.json()).error).toMatch(/FR scheduled: 2 future prices/);
  });

  it('refuses (502) when the automatic prices could not be read (manual only would be partial)', async () => {
    appleApiRequest.mockImplementation(async (_conn: unknown, endpoint: string) => {
      if (endpoint.endsWith('/manualPrices')) return page([{ territory: 'USA', point: 'usa-499', price: '4.99', currency: 'USD' }]);
      throw Object.assign(new Error('not found'), { status: 404 });
    });
    const res = await GET(request());
    expect(res.status).toBe(502);
    expect((await res.json()).error).toMatch(/only manual prices were read/);
  });
});
