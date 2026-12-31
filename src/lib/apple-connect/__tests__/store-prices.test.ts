import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { AppleConnectCredentials } from '@/lib/apple-connect/types';
import { appleKeyConnection } from '@/lib/key-token-source';
import { AppleApiError } from '@/lib/apple-connect/client';

const appleApiRequest = vi.fn();
vi.mock('@/lib/apple-connect/client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/apple-connect/client')>();
  return { ...actual, appleApiRequest: (...args: unknown[]) => appleApiRequest(...args) };
});

import { inAppPurchaseStorePrices, subscriptionStorePrices } from '../store-prices';
import { FakeAppleServer, SUB_ID } from '@/lib/adapters/__tests__/fake-apple';
import { RequestBudget } from '@/lib/utils/request-budget';

const credentials: AppleConnectCredentials = { keyId: 'KEY123', issuerId: '00000000-0000-0000-0000-000000000000', privateKey: 'unused', bundleId: 'com.example.app' };
const connection = appleKeyConnection(credentials);
const now = () => new Date('2026-12-31T12:00:00Z');

describe('subscriptionStorePrices (PRI-267)', () => {
  let server: FakeAppleServer;
  beforeEach(() => {
    server = new FakeAppleServer();
    appleApiRequest.mockReset();
    appleApiRequest.mockImplementation(server.handle);
  });

  it("anchors at the base territory's current point (not USA): its equalizations, alpha-2, two reads with the caller's budget", async () => {
    server.seed('GB', '24.99', '2025-01-01');
    server.seed('GB', '26.99', '2026-06-01'); // current: the latest start date
    server.seed('US', '19.99');
    const budget = new RequestBudget();
    const result = await subscriptionStorePrices(connection, SUB_ID, 'GB', { budget }, { now });
    expect(server.calls.map((c) => `${c.method} ${c.endpoint}`)).toEqual([
      `GET /subscriptions/${SUB_ID}/prices`,
      `GET /subscriptionPricePoints/${encodeURIComponent(server.point('GB', '26.99'))}/equalizations`,
    ]);
    expect(server.calls.every((c) => c.options.budget === budget)).toBe(true);
    if (!result.storePrices) throw new Error('expected a table');
    expect(result.storePrices.store).toBe('app-store');
    expect(result.storePrices.readAt).toBe('2026-12-31T12:00:00.000Z');
    expect(result.storePrices.anchor).toEqual({ territory: 'GB', currency: 'GBP', price: '26.99', pricePointId: server.point('GB', '26.99') });
    // the fake's tier 2 elsewhere: US 29.99, DE 29.99, BG 11.99
    expect(result.storePrices.prices).toEqual({
      GB: { currency: 'GBP', price: '26.99', pricePointId: server.point('GB', '26.99') },
      US: { currency: 'USD', price: '29.99', pricePointId: server.point('US', '29.99') },
      DE: { currency: 'EUR', price: '29.99', pricePointId: server.point('DE', '29.99') },
      BG: { currency: 'EUR', price: '11.99', pricePointId: server.point('BG', '11.99') },
    });
  });

  it('a future price is not the anchor', async () => {
    server.seed('GB', '24.99');
    server.seed('GB', '29.99', '2027-03-01');
    const result = await subscriptionStorePrices(connection, SUB_ID, 'GB', {}, { now });
    expect(result.storePrices?.anchor.price).toBe('24.99');
  });

  it('no price in the base territory, or two prices on the latest date, is a reason and no equalizations are read', async () => {
    server.seed('US', '19.99');
    expect(await subscriptionStorePrices(connection, SUB_ID, 'GB', {}, { now })).toEqual({ storePrices: null, reason: 'GB has no price' });
    server.seed('GB', '24.99', '2026-01-01');
    server.seed('GB', '26.99', '2026-01-01');
    const result = await subscriptionStorePrices(connection, SUB_ID, 'GB', {}, { now });
    expect(result).toEqual({ storePrices: null, reason: 'GB: 2 prices share the latest start date' });
    expect(server.calls.filter((c) => c.endpoint.includes('equalizations'))).toEqual([]);
  });

  it('a price without its price point is a reason, never a guessed anchor', async () => {
    const id = server.seed('GB', '24.99');
    server.dropPointRelationship.add(id);
    const result = await subscriptionStorePrices(connection, SUB_ID, 'GB', {}, { now });
    expect(result.storePrices).toBeNull();
  });
});

describe('inAppPurchaseStorePrices (PRI-267)', () => {
  const IAP_ID = '6400000001';
  const point = (id: string, alpha3: string, price: string) => ({
    id,
    type: 'inAppPurchasePricePoints',
    attributes: { customerPrice: price, proceeds: '1' },
    relationships: { territory: { data: { id: alpha3, type: 'territories' } } },
  });
  const territories = [
    { id: 'GBR', type: 'territories', attributes: { currency: 'GBP' } },
    { id: 'USA', type: 'territories', attributes: { currency: 'USD' } },
    { id: 'JPN', type: 'territories', attributes: { currency: 'JPY' } },
    { id: 'FRA', type: 'territories', attributes: { currency: 'EUR' } },
  ];
  let base: string | null;
  let calls: string[];
  beforeEach(() => {
    base = 'GBR';
    calls = [];
    appleApiRequest.mockReset();
    appleApiRequest.mockImplementation(async (_c: unknown, endpoint: string, options: Record<string, unknown> = {}) => {
      calls.push(endpoint);
      expect(options.budget).toBeInstanceOf(RequestBudget);
      if (endpoint === `/inAppPurchasePriceSchedules/${IAP_ID}/baseTerritory`) {
        if (!base) throw new AppleApiError(404, 'NOT_FOUND', 'Not found', 'No schedule');
        return { data: { id: base, type: 'territories' } };
      }
      if (endpoint === `/inAppPurchasePriceSchedules/${IAP_ID}/manualPrices`) {
        return {
          data: [
            {
              id: 'm-gbr',
              type: 'inAppPurchasePrices',
              attributes: { startDate: null, endDate: null },
              relationships: { territory: { data: { id: 'GBR' } }, inAppPurchasePricePoint: { data: { id: 'p-gbr-499' } } },
            },
          ],
          included: [point('p-gbr-499', 'GBR', '4.99'), territories[0]],
          links: { self: 'x' },
        };
      }
      if (endpoint === `/inAppPurchasePriceSchedules/${IAP_ID}/automaticPrices`) return { data: [], included: [], links: { self: 'x' } };
      if (endpoint === '/inAppPurchasePricePoints/p-gbr-499/equalizations') {
        return {
          data: [point('p-usa', 'USA', '5.99'), point('p-jpn', 'JPN', '900'), point('p-fra-a', 'FRA', '5.99'), point('p-fra-b', 'FRA', '6.99'), point('p-x', 'XXX', '1')],
          included: territories,
          links: { self: 'x' },
        };
      }
      throw new Error(`unexpected ${endpoint}`);
    });
  });

  it("anchors at the schedule base territory's current point: four reads (base, manual, automatic, equalizations); a territory listed twice or unknown is left out", async () => {
    const result = await inAppPurchaseStorePrices(connection, IAP_ID, { budget: new RequestBudget() }, { now });
    expect(calls).toEqual([
      `/inAppPurchasePriceSchedules/${IAP_ID}/baseTerritory`,
      `/inAppPurchasePriceSchedules/${IAP_ID}/manualPrices`,
      `/inAppPurchasePriceSchedules/${IAP_ID}/automaticPrices`,
      '/inAppPurchasePricePoints/p-gbr-499/equalizations',
    ]);
    expect(result.storePrices?.anchor).toEqual({ territory: 'GB', currency: 'GBP', price: '4.99', pricePointId: 'p-gbr-499' });
    expect(result.storePrices?.prices).toEqual({
      GB: { currency: 'GBP', price: '4.99', pricePointId: 'p-gbr-499' },
      US: { currency: 'USD', price: '5.99', pricePointId: 'p-usa' },
      JP: { currency: 'JPY', price: '900', pricePointId: 'p-jpn' },
    });
  });

  it('a base territory named by the caller (PRI-283): anchored there, without reading the schedule base territory (three reads)', async () => {
    base = 'USA';
    const result = await inAppPurchaseStorePrices(connection, IAP_ID, { budget: new RequestBudget() }, { now, territory: 'GB' });
    expect(calls).toEqual([
      `/inAppPurchasePriceSchedules/${IAP_ID}/manualPrices`,
      `/inAppPurchasePriceSchedules/${IAP_ID}/automaticPrices`,
      '/inAppPurchasePricePoints/p-gbr-499/equalizations',
    ]);
    expect(result.storePrices?.anchor.territory).toBe('GB');
  });

  it('no price schedule base territory is a reason, and nothing else is read', async () => {
    base = null;
    expect(await inAppPurchaseStorePrices(connection, IAP_ID, { budget: new RequestBudget() }, { now })).toEqual({
      storePrices: null,
      reason: 'the price schedule has no readable base territory',
    });
    expect(calls).toHaveLength(1);
  });

  it('a base territory without a price is a reason', async () => {
    base = 'USA';
    const result = await inAppPurchaseStorePrices(connection, IAP_ID, { budget: new RequestBudget() }, { now });
    expect(result).toEqual({ storePrices: null, reason: 'US has no price' });
    expect(calls.some((c) => c.includes('equalizations'))).toBe(false);
  });
});
