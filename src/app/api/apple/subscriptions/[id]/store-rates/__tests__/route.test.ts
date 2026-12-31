import { describe, it, expect, vi, beforeEach } from 'vitest';
import { NextRequest } from 'next/server';
import { ApiError } from '@/lib/utils/api-error';
import { RequestBudget } from '@/lib/utils/request-budget';
import { appleHeaders } from '@/app/api/__tests__/helpers';

let signedIn = true;
const assertSubscriptionInApp = vi.fn(async (..._args: unknown[]) => {});
vi.mock('@/lib/apple-connect/ownership', () => ({ assertSubscriptionInApp: (...args: unknown[]) => assertSubscriptionInApp(...args) }));
const subscriptionStoreRates = vi.fn();
vi.mock('@/lib/apple-connect/store-rates', () => ({ subscriptionStoreRates: (...args: unknown[]) => subscriptionStoreRates(...args) }));
const subscriptionStorePrices = vi.fn();
vi.mock('@/lib/apple-connect/store-prices', () => ({ subscriptionStorePrices: (...args: unknown[]) => subscriptionStorePrices(...args) }));

import { GET } from '../route';

const call = (id: string, query = '') =>
  GET(new NextRequest(`http://localhost/api/apple/subscriptions/${id}/store-rates${query}`, { headers: signedIn ? appleHeaders() : {} }), { params: Promise.resolve({ id }) });

beforeEach(() => {
  signedIn = true;
  assertSubscriptionInApp.mockReset();
  assertSubscriptionInApp.mockResolvedValue(undefined);
  subscriptionStoreRates.mockReset();
  subscriptionStorePrices.mockReset();
});

describe('GET /api/apple/subscriptions/[id]/store-rates', () => {
  it("answers the App Store's equalization rates for the app's own subscription, with one budget", async () => {
    const rates = { store: 'app-store', regions: { US: { currency: 'USD', unitsPerUsd: 1 }, GB: { currency: 'GBP', unitsPerUsd: 0.79 } } };
    subscriptionStoreRates.mockResolvedValue(rates);
    const res = await call('123');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(rates);
    const ctx = assertSubscriptionInApp.mock.calls[0][2] as { budget: RequestBudget };
    expect(ctx.budget).toBeInstanceOf(RequestBudget);
    expect(subscriptionStoreRates).toHaveBeenCalledWith(expect.objectContaining({ bundleId: 'com.example.test' }), '123', ctx);
  });

  it("refuses another app's subscription before reading anything", async () => {
    assertSubscriptionInApp.mockRejectedValue(new ApiError('not in this app', { status: 409, code: 'APP_MISMATCH', platform: 'apple' }));
    expect((await call('456')).status).toBe(409);
    expect(subscriptionStoreRates).not.toHaveBeenCalled();
  });

  it('only a numeric subscription ID, and only with a token', async () => {
    expect((await call('abc')).status).toBe(400);
    signedIn = false;
    expect((await call('123')).status).toBe(401);
    expect(assertSubscriptionInApp).not.toHaveBeenCalled();
  });

  describe('?anchor=base (PRI-267, Store price column)', () => {
    it("answers Apple's equalizations of the base territory's current point, after the ownership check, with one budget", async () => {
      const result = { storePrices: { store: 'app-store', anchor: { territory: 'GB', currency: 'GBP', price: '4.99' }, readAt: 'x', prices: {} } };
      subscriptionStorePrices.mockResolvedValue(result);
      const res = await call('123', '?anchor=base&territory=GB');
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual(result);
      const ctx = assertSubscriptionInApp.mock.calls[0][2] as { budget: RequestBudget };
      expect(subscriptionStorePrices).toHaveBeenCalledWith(expect.objectContaining({ bundleId: 'com.example.test' }), '123', 'GB', ctx);
      expect(subscriptionStoreRates).not.toHaveBeenCalled();
    });

    it('needs a known alpha-2 base territory (no default) and only "base"; nothing is read otherwise', async () => {
      for (const query of ['?anchor=base', '?anchor=base&territory=GBR', '?anchor=base&territory=gb', '?anchor=base&territory=ZZ', '?anchor=usa&territory=GB']) {
        expect((await call('123', query)).status).toBe(400);
      }
      expect(assertSubscriptionInApp).not.toHaveBeenCalled();
      expect(subscriptionStorePrices).not.toHaveBeenCalled();
    });

    it("refuses another app's subscription before reading prices", async () => {
      assertSubscriptionInApp.mockRejectedValue(new ApiError('not in this app', { status: 409, code: 'APP_MISMATCH', platform: 'apple' }));
      expect((await call('456', '?anchor=base&territory=GB')).status).toBe(409);
      expect(subscriptionStorePrices).not.toHaveBeenCalled();
    });
  });
});
