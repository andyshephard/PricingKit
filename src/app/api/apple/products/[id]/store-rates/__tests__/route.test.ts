import { describe, it, expect, vi, beforeEach } from 'vitest';
import { NextRequest } from 'next/server';
import { ApiError } from '@/lib/utils/api-error';
import { RequestBudget } from '@/lib/utils/request-budget';
import { appleHeaders } from '@/app/api/__tests__/helpers';

let signedIn = true;
const getInAppPurchase = vi.fn();
vi.mock('@/lib/apple-connect/products', () => ({ getInAppPurchase: (...args: unknown[]) => getInAppPurchase(...args) }));
const inAppPurchaseStoreRates = vi.fn();
vi.mock('@/lib/apple-connect/store-rates', () => ({ inAppPurchaseStoreRates: (...args: unknown[]) => inAppPurchaseStoreRates(...args) }));

import { GET } from '../route';

const call = (id: string) =>
  GET(new NextRequest(`http://localhost/api/apple/products/${id}/store-rates`, { headers: signedIn ? appleHeaders() : {} }), { params: Promise.resolve({ id }) });

beforeEach(() => {
  signedIn = true;
  getInAppPurchase.mockReset();
  inAppPurchaseStoreRates.mockReset();
});

describe('GET /api/apple/products/[id]/store-rates (PRI-213)', () => {
  it("answers the App Store's equalization rates for the app's own in-app purchase (found by SKU), with one budget", async () => {
    const rates = { store: 'app-store', regions: { US: { currency: 'USD', unitsPerUsd: 1 }, GB: { currency: 'GBP', unitsPerUsd: 0.79 } } };
    getInAppPurchase.mockResolvedValue({ id: '6400000001', productId: 'com.example.coins' });
    inAppPurchaseStoreRates.mockResolvedValue(rates);
    const res = await call('com.example.coins');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(rates);
    expect(getInAppPurchase).toHaveBeenCalledWith(expect.objectContaining({ bundleId: 'com.example.test' }), 'com.example.coins', expect.anything());
    const ctx = getInAppPurchase.mock.calls[0][2] as { budget: RequestBudget };
    expect(ctx.budget).toBeInstanceOf(RequestBudget);
    expect(inAppPurchaseStoreRates).toHaveBeenCalledWith(expect.anything(), '6400000001', ctx);
  });

  it("a product that isn't in the selected app is a 404, and nothing else is read", async () => {
    getInAppPurchase.mockResolvedValue(null);
    expect((await call('com.other.coins')).status).toBe(404);
    expect(inAppPurchaseStoreRates).not.toHaveBeenCalled();
  });

  it("passes Apple's refusal status through", async () => {
    getInAppPurchase.mockResolvedValue({ id: '6400000001', productId: 'com.example.coins' });
    inAppPurchaseStoreRates.mockRejectedValue(new ApiError('slow down', { status: 429, platform: 'apple' }));
    expect((await call('com.example.coins')).status).toBe(429);
  });

  it('only a valid product ID, and only with a token', async () => {
    expect((await call('bad%20id%3Cscript%3E')).status).toBe(400);
    signedIn = false;
    expect((await call('com.example.coins')).status).toBe(401);
    expect(getInAppPurchase).not.toHaveBeenCalled();
  });
});
