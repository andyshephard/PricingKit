import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { AppleConnectCredentials } from '@/lib/apple-connect/types';
import { appleKeyConnection } from '@/lib/key-token-source';

const appleApiRequest = vi.fn();
vi.mock('@/lib/apple-connect/client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/apple-connect/client')>();
  return { ...actual, appleApiRequest: (...args: unknown[]) => appleApiRequest(...args) };
});

import { inAppPurchaseStoreRates, subscriptionStoreRates } from '../store-rates';
import { FakeAppleServer, SUB_ID } from '@/lib/adapters/__tests__/fake-apple';
import { RequestBudget } from '@/lib/utils/request-budget';

const credentials: AppleConnectCredentials = { keyId: 'KEY123', issuerId: '00000000-0000-0000-0000-000000000000', privateKey: 'unused', bundleId: 'com.example.app' };
const connection = appleKeyConnection(credentials);

let server: FakeAppleServer;
beforeEach(() => {
  server = new FakeAppleServer();
  appleApiRequest.mockReset();
  appleApiRequest.mockImplementation(server.handle);
});

describe('subscriptionStoreRates (PRI-197)', () => {
  it("equalizes the USA point nearest USD 100: each territory's proceeds over the US proceeds, alpha-2, read-only", async () => {
    const budget = new RequestBudget();
    const rates = await subscriptionStoreRates(connection, SUB_ID, { budget });
    // the fake's USA ladder tops out at 34.99 (tier 3): GB 29.99, DE 31.99, proceeds 70%
    expect(server.calls.map((c) => `${c.method} ${c.endpoint}`)).toEqual([
      `GET /subscriptions/${SUB_ID}/pricePoints`,
      `GET /subscriptionPricePoints/${encodeURIComponent(server.point('US', '34.99'))}/equalizations`,
    ]);
    expect(server.calls.every((c) => c.options.budget === budget)).toBe(true);
    expect(rates.store).toBe('app-store');
    expect(rates.regions.US).toEqual({ currency: 'USD', unitsPerUsd: 1 });
    expect(rates.regions.GB.currency).toBe('GBP');
    expect(rates.regions.GB.unitsPerUsd).toBeCloseTo(20.99 / 24.49, 6);
    expect(rates.regions.DE.unitsPerUsd).toBeCloseTo(22.39 / 24.49, 6);
    expect(rates.regions.USA).toBeUndefined();
    // The same two reads give the local tax factors (PRI-265): the fake takes no VAT out (proceeds 70% everywhere)
    expect(rates.taxFactors?.US).toBe(1);
    expect(rates.taxFactors?.GB).toBeCloseTo(1, 3);
    expect(rates.taxFactors?.DE).toBeCloseTo(1, 3);
  });
});

describe('inAppPurchaseStoreRates (PRI-213)', () => {
  const IAP_ID = '6400000001';
  const usaLadder = ['0.99', '99.99', '109.99', '0'].map((price, i) => ({
    id: `usa-${i}`,
    type: 'inAppPurchasePricePoints',
    attributes: { customerPrice: price, proceeds: (Number(price) * 0.7).toFixed(2) },
    relationships: { territory: { data: { id: 'USA', type: 'territories' } } },
  }));
  const equalized = [
    { id: 'gbr', alpha3: 'GBR', currency: 'GBP', proceeds: '58.32' },
    { id: 'jpn', alpha3: 'JPN', currency: 'JPY', proceeds: '10500' },
    { id: 'nowhere', alpha3: undefined, currency: 'XXX', proceeds: '1' },
  ];
  function iapServer(endpoint: string, options: Record<string, unknown> = {}) {
    const query = (options.queryParams ?? {}) as Record<string, string>;
    if (endpoint === `/inAppPurchases/${IAP_ID}/pricePoints`) {
      expect(options.apiVersion).toBe('v2');
      expect(query['filter[territory]']).toBe('USA');
      return { data: usaLadder, included: [{ id: 'USA', type: 'territories', attributes: { currency: 'USD' } }], links: { self: 'x' } };
    }
    if (endpoint === '/inAppPurchasePricePoints/usa-1/equalizations') {
      return {
        data: equalized.map((p) => ({
          id: p.id,
          type: 'inAppPurchasePricePoints',
          attributes: { customerPrice: '1', proceeds: p.proceeds },
          relationships: p.alpha3 ? { territory: { data: { id: p.alpha3, type: 'territories' } } } : {},
        })),
        included: equalized.filter((p) => p.alpha3).map((p) => ({ id: p.alpha3, type: 'territories', attributes: { currency: p.currency } })),
        links: { self: 'x' },
      };
    }
    throw new Error(`unexpected ${endpoint}`);
  }

  it("equalizes the USA point nearest USD 100 (99.99): proceeds over US proceeds, alpha-2, territories from relationships only", async () => {
    appleApiRequest.mockImplementation((_c: unknown, endpoint: string, options: Record<string, unknown>) => iapServer(endpoint, options));
    const budget = new RequestBudget();
    const rates = await inAppPurchaseStoreRates(connection, IAP_ID, { budget });
    expect(appleApiRequest.mock.calls.map((c) => c[1])).toEqual([`/inAppPurchases/${IAP_ID}/pricePoints`, '/inAppPurchasePricePoints/usa-1/equalizations']);
    expect(appleApiRequest.mock.calls.every((c) => (c[2] as { budget?: unknown }).budget === budget)).toBe(true);
    expect(rates.store).toBe('app-store');
    expect(rates.regions.US).toEqual({ currency: 'USD', unitsPerUsd: 1 });
    expect(rates.regions.GB.currency).toBe('GBP');
    expect(rates.regions.GB.unitsPerUsd).toBeCloseTo(58.32 / 69.99, 6);
    expect(rates.regions.JP.unitsPerUsd).toBeCloseTo(10500 / 69.99, 6);
    expect(Object.keys(rates.regions).sort()).toEqual(['GB', 'JP', 'US']);
  });

  it('no USA price points: no rates and no equalizations read', async () => {
    appleApiRequest.mockResolvedValue({ data: [], links: { self: 'x' } });
    expect(await inAppPurchaseStoreRates(connection, IAP_ID)).toEqual({ store: 'app-store', regions: {} });
    expect(appleApiRequest).toHaveBeenCalledTimes(1);
  });
});
