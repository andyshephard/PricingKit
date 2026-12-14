import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { AppleConnectCredentials } from '@/lib/apple-connect/types';
import { appleKeyConnection } from '@/lib/key-token-source';

const appleApiRequest = vi.fn();
vi.mock('@/lib/apple-connect/client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/apple-connect/client')>();
  return { ...actual, appleApiRequest: (...args: unknown[]) => appleApiRequest(...args) };
});

import { subscriptionStoreRates } from '../store-rates';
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
  });
});
