import { describe, it, expect, vi, beforeEach } from 'vitest';
import { NextRequest } from 'next/server';
import { ApiError } from '@/lib/utils/api-error';

import { appleHeaders } from '@/app/api/__tests__/helpers';

// No network: every Apple call is mocked

const getInAppPurchase = vi.fn();
const listInAppPurchasePriceEntries = vi.fn();
const getBaseTerritoryForProduct = vi.fn();
const replaceInAppPurchaseManualPrices = vi.fn();
const resolvePPPPricesToPricePoints = vi.fn();
const updateInAppPurchasePrices = vi.fn();
vi.mock('@/lib/apple-connect', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/apple-connect')>();
  return {
    ...actual,
    getInAppPurchase: (...args: unknown[]) => getInAppPurchase(...args),
    listInAppPurchasePriceEntries: (...args: unknown[]) => listInAppPurchasePriceEntries(...args),
    getBaseTerritoryForProduct: (...args: unknown[]) => getBaseTerritoryForProduct(...args),
    replaceInAppPurchaseManualPrices: (...args: unknown[]) => replaceInAppPurchaseManualPrices(...args),
    resolvePPPPricesToPricePoints: (...args: unknown[]) => resolvePPPPricesToPricePoints(...args),
    updateInAppPurchasePrices: (...args: unknown[]) => updateInAppPurchasePrices(...args),
  };
});

import { GET, PATCH } from '../route';

const params = () => ({ params: Promise.resolve({ id: 'coins_100' }) });

// Strict-reader entries (alpha-2 territory from the relationship)
function entry(territory: string, price: string, currency: string, dates: { startDate?: string; endDate?: string } = {}) {
  return {
    priceId: `price-${territory}-${price}`,
    territory,
    startDate: dates.startDate ?? null,
    endDate: dates.endDate ?? null,
    manual: territory === 'US',
    pricePoint: { id: `pp-${territory}-${price}`, customerPrice: price, proceeds: '0.70' },
    currency,
  };
}
const product = { id: 'iap-1', productId: 'coins_100', name: 'Coins', prices: {} };

function appleFailure(status: number) {
  return new ApiError(`Apple returned ${status}`, { status, platform: 'apple' });
}

beforeEach(() => {
  getInAppPurchase.mockReset();
  listInAppPurchasePriceEntries.mockReset();
  listInAppPurchasePriceEntries.mockResolvedValue({ entries: [], warnings: [] });
  getBaseTerritoryForProduct.mockReset();
  replaceInAppPurchaseManualPrices.mockReset();
  resolvePPPPricesToPricePoints.mockReset();
  updateInAppPurchasePrices.mockReset();
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

describe('GET /api/apple/products/[id]', () => {
  it.each([401, 403, 429, 503])('maps a %i read failure to its status', async (status) => {
    getInAppPurchase.mockRejectedValue(appleFailure(status));

    const response = await GET(new NextRequest('http://localhost/x', { headers: appleHeaders() }), params());

    expect(response.status).toBe(status);
    const { error } = await response.json();
    if (status === 401) {
      expect(error).toMatch(/refused the access token/);
      expect(response.headers.get('date')).toBeTruthy();
    }
    if (status === 403) expect(error).toMatch(/Access denied/);
  });

  it('returns 404 only when the product genuinely does not exist', async () => {
    getInAppPurchase.mockResolvedValue(null);

    const response = await GET(new NextRequest('http://localhost/x', { headers: appleHeaders() }), params());

    expect(response.status).toBe(404);
    expect((await response.json()).error).toBe('Product not found');
  });

  it('fails instead of returning empty prices when the price read fails', async () => {
    getInAppPurchase.mockResolvedValue({ ...product });
    listInAppPurchasePriceEntries.mockRejectedValue(appleFailure(500));
    getBaseTerritoryForProduct.mockResolvedValue('USA');

    const response = await GET(new NextRequest('http://localhost/x', { headers: appleHeaders() }), params());

    expect(response.status).toBe(500);
  });

  it('shows current and scheduled prices apart, keyed by alpha-3, never a scheduled price as current', async () => {
    getInAppPurchase.mockResolvedValue({ ...product });
    getBaseTerritoryForProduct.mockResolvedValue('USA');
    listInAppPurchasePriceEntries.mockResolvedValue({
      entries: [
        // The future entry comes first: the old reader took the first entry per territory
        entry('US', '1.99', 'USD', { startDate: '2999-01-01' }),
        entry('US', '0.99', 'USD', { endDate: '2999-01-01' }),
        entry('GB', '0.5', 'GBP', { startDate: '2020-01-01', endDate: '2021-01-01' }),
        entry('GB', '0.99', 'GBP', { startDate: '2021-01-01' }),
      ],
      warnings: [],
    });

    const response = await GET(new NextRequest('http://localhost/x', { headers: appleHeaders() }), params());

    expect(response.status).toBe(200);
    const { product: body } = await response.json();
    expect(body.baseTerritory).toBe('USA');
    expect(body.prices).toEqual({
      USA: { territoryCode: 'USA', currency: 'USD', customerPrice: '0.99', proceeds: '0.7', pricePointId: 'pp-US-0.99' },
      GBR: { territoryCode: 'GBR', currency: 'GBP', customerPrice: '0.99', proceeds: '0.7', pricePointId: 'pp-GB-0.99' },
    });
    expect(body.scheduledPrices).toEqual({
      USA: { territoryCode: 'USA', currency: 'USD', customerPrice: '1.99', proceeds: '0.7', pricePointId: 'pp-US-1.99', startDate: '2999-01-01' },
    });
    expect(body.priceProblems).toBeUndefined();
  });

  it('lists unreadable prices as problems instead of defaulting the currency or picking one', async () => {
    getInAppPurchase.mockResolvedValue({ ...product });
    getBaseTerritoryForProduct.mockResolvedValue('USA');
    listInAppPurchasePriceEntries.mockResolvedValue({
      entries: [
        entry('US', '0.99', 'USD'),
        { ...entry('FR', '0.99', 'EUR'), currency: undefined, problem: 'price price-FR-0.99: territory FR has no currency' },
        entry('DE', '0.99', 'EUR', { startDate: '2999-01-01' }),
        entry('DE', '1.99', 'EUR', { startDate: '2999-02-01' }),
      ],
      warnings: ['automatic prices: not found'],
    });

    const response = await GET(new NextRequest('http://localhost/x', { headers: appleHeaders() }), params());

    expect(response.status).toBe(200);
    const { product: body } = await response.json();
    expect(Object.keys(body.prices)).toEqual(['USA']);
    expect(body.scheduledPrices).toEqual({});
    expect(body.priceProblems).toEqual([
      'automatic prices: not found',
      'DE scheduled: 2 future prices (0.99 from 2999-01-01, 1.99 from 2999-02-01)',
      'FR current: price price-FR-0.99: territory FR has no currency',
    ]);
  });

  it('fails instead of guessing USA when the base territory read fails', async () => {
    getInAppPurchase.mockResolvedValue({ ...product });
    getBaseTerritoryForProduct.mockRejectedValue(appleFailure(503));

    const response = await GET(new NextRequest('http://localhost/x', { headers: appleHeaders() }), params());

    expect(response.status).toBe(503);
  });
});

describe('PATCH /api/apple/products/[id]', () => {
  it('reports a completed write with refreshError when the reload fails', async () => {
    getInAppPurchase
      .mockResolvedValueOnce({ ...product })
      .mockRejectedValueOnce(appleFailure(503));
    getBaseTerritoryForProduct.mockResolvedValue('USA');
    replaceInAppPurchaseManualPrices.mockResolvedValue({ sent: 1, kept: 0, keptScheduled: [] });

    const response = await PATCH(
      new NextRequest('http://localhost/x', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', ...appleHeaders() },
        body: JSON.stringify({ prices: { USA: { pricePointId: 'pp-usa' } } }),
      }),
      params()
    );
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.success).toBe(true);
    expect(body.updated).toBe(1);
    expect(body.product).toBeNull();
    expect(body.refreshError).toBe('Apple returned 503');
  });

  function patch(prices: Record<string, unknown>) {
    return PATCH(
      new NextRequest('http://localhost/x', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', ...appleHeaders() },
        body: JSON.stringify({ prices }),
      }),
      params()
    );
  }

  it("writes nothing for a product that isn't in the session app (looked up by SKU in that app only)", async () => {
    getInAppPurchase.mockResolvedValue(null);
    const response = await patch({ GB: { pricePointId: 'pp-gb' } });
    expect(response.status).toBe(404);
    expect(replaceInAppPurchaseManualPrices).not.toHaveBeenCalled();
    expect(updateInAppPurchasePrices).not.toHaveBeenCalled();
  });

  it('reloads prices after the write with the strict reader and the same budget', async () => {
    getInAppPurchase.mockResolvedValue({ ...product });
    getBaseTerritoryForProduct.mockResolvedValue('USA');
    replaceInAppPurchaseManualPrices.mockResolvedValue({ sent: 1, kept: 0, keptScheduled: [] });
    listInAppPurchasePriceEntries.mockResolvedValue({
      entries: [entry('US', '2.99', 'USD', { startDate: '2999-01-01' }), entry('US', '0.99', 'USD')],
      warnings: [],
    });

    const response = await patch({ USA: { pricePointId: 'pp-usa', startDate: '2999-01-01' } });
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.product.prices.USA.customerPrice).toBe('0.99');
    expect(body.product.scheduledPrices.USA).toMatchObject({ customerPrice: '2.99', startDate: '2999-01-01' });
    const [, iapId, ctx] = listInAppPurchasePriceEntries.mock.calls[0];
    expect(iapId).toBe('iap-1');
    expect(ctx).toBe(replaceInAppPurchaseManualPrices.mock.calls[0][4]);
  });

  it('sends every territory in one schedule, not one schedule per territory', async () => {
    getInAppPurchase.mockResolvedValue({ ...product });
    getBaseTerritoryForProduct.mockResolvedValue('GBR');
    replaceInAppPurchaseManualPrices.mockResolvedValue({ sent: 2, kept: 5, keptScheduled: [{ territoryId: 'GBR', startDate: '2099-01-01' }] });

    const response = await patch({ GB: { pricePointId: 'pp-gb' }, FR: { pricePointId: 'pp-fr', startDate: '2099-01-01' } });
    expect(response.status).toBe(200);
    expect(replaceInAppPurchaseManualPrices).toHaveBeenCalledTimes(1);
    const [, iapId, changes, base] = replaceInAppPurchaseManualPrices.mock.calls[0];
    expect(iapId).toBe('iap-1');
    expect(changes).toEqual({ GB: { pricePointId: 'pp-gb' }, FR: { pricePointId: 'pp-fr', startDate: '2099-01-01' } });
    expect(base).toBe('GBR');
    const body = await response.json();
    expect(body.updated).toBe(2);
    expect(body.keptScheduled).toEqual([{ territoryId: 'GBR', startDate: '2099-01-01' }]);
  });

  it('refuses several territories for a product without a schedule (no base territory to keep)', async () => {
    getInAppPurchase.mockResolvedValue({ ...product });
    getBaseTerritoryForProduct.mockResolvedValue(null);
    const response = await patch({ GB: { pricePointId: 'pp-gb' }, FR: { pricePointId: 'pp-fr' } });
    expect(response.status).toBe(422);
    expect(replaceInAppPurchaseManualPrices).not.toHaveBeenCalled();
  });

  it('calculated (PPP) prices go through the same merge, so untouched territories keep their prices', async () => {
    getInAppPurchase.mockResolvedValue({ ...product });
    getBaseTerritoryForProduct.mockResolvedValue('USA');
    resolvePPPPricesToPricePoints.mockResolvedValue({
      resolved: [
        { territoryId: 'USA', pricePointId: 'pp-usa' },
        { territoryId: 'GBR', pricePointId: 'pp-gbr' },
      ],
      skipped: ['FRA: no cached tier data for EUR'],
    });
    replaceInAppPurchaseManualPrices.mockResolvedValue({ sent: 2, kept: 3, keptScheduled: [] });

    const response = await patch({
      USA: { currencyCode: 'USD', units: '4', nanos: 990000000 },
      GBR: { currencyCode: 'GBP', units: '3', nanos: 990000000 },
      FRA: { currencyCode: 'EUR', units: '4', nanos: 490000000 },
    });
    expect(response.status).toBe(200);
    expect(updateInAppPurchasePrices).not.toHaveBeenCalled();
    expect(replaceInAppPurchaseManualPrices).toHaveBeenCalledTimes(1);
    const [, , changes, base] = replaceInAppPurchaseManualPrices.mock.calls[0];
    expect(changes).toEqual({ USA: { pricePointId: 'pp-usa' }, GBR: { pricePointId: 'pp-gbr' } });
    expect(base).toBe('USA');
    const body = await response.json();
    expect(body.updated).toBe(2);
    expect(body.skipped).toEqual(['FRA: no cached tier data for EUR']);
  });

  it('refuses calculated prices when the base territory could not be resolved', async () => {
    getInAppPurchase.mockResolvedValue({ ...product });
    getBaseTerritoryForProduct.mockResolvedValue('USA');
    resolvePPPPricesToPricePoints.mockResolvedValue({ resolved: [{ territoryId: 'GBR', pricePointId: 'pp-gbr' }], skipped: ['USA: none'] });
    const response = await patch({
      USA: { currencyCode: 'USD', units: '4' },
      GBR: { currencyCode: 'GBP', units: '3' },
    });
    expect(response.status).toBe(422);
    expect(replaceInAppPurchaseManualPrices).not.toHaveBeenCalled();
  });

  it('uses a single immediate price as the base of a new schedule', async () => {
    getInAppPurchase.mockResolvedValue({ ...product });
    getBaseTerritoryForProduct.mockResolvedValue(null);
    replaceInAppPurchaseManualPrices.mockResolvedValue({ sent: 1, kept: 0, keptScheduled: [] });
    await patch({ GB: { pricePointId: 'pp-gb' } });
    expect(replaceInAppPurchaseManualPrices.mock.calls[0][3]).toBe('GBR');
  });
});
