import { describe, it, expect, vi, beforeEach } from 'vitest';
import { NextRequest } from 'next/server';
import type { InAppProduct } from '@/lib/google-play/types';

import { googleHeaders } from '@/app/api/__tests__/helpers';
import { GooglePlayApiError } from '@/lib/google-play/client';
import { GOOGLE_REFUSED_TOKEN_MESSAGE } from '@/app/api/_lib/google-error';

// No network: every Google Play call is mocked

const getInAppProduct = vi.fn();
const updateInAppProductPrices = vi.fn();
vi.mock('@/lib/google-play/products', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/google-play/products')>();
  return {
    ...actual,
    getInAppProduct: (...args: unknown[]) => getInAppProduct(...args),
    updateInAppProductPrices: (...args: unknown[]) => updateInAppProductPrices(...args),
  };
});

const getSubscription = vi.fn();
const updateBasePlanPrices = vi.fn();
vi.mock('@/lib/google-play/subscriptions', () => ({
  getSubscription: (...args: unknown[]) => getSubscription(...args),
  updateBasePlanPrices: (...args: unknown[]) => updateBasePlanPrices(...args),
}));

// Play's live billing currency per region (one price conversion per request)
const fetchLiveRegions = vi.fn();
vi.mock('@/lib/google-play/region-currencies', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/google-play/region-currencies')>();
  return { ...actual, fetchLiveRegions: (...args: unknown[]) => fetchLiveRegions(...args) };
});

// The day's exchange rates (units per USD), for a fixed price in another currency
const getExchangeRates = vi.fn();
vi.mock('@/lib/exchange-rates/client', () => ({ getExchangeRates: (...args: unknown[]) => getExchangeRates(...args) }));
/** 2025-12-14 00:00 UTC */
const RATES_TIMESTAMP = 1_765_670_400;
const rates = { base: 'USD', timestamp: RATES_TIMESTAMP, fetchedAt: '2026-12-14T01:00:00.000Z', rates: { USD: 1, JPY: 150, EUR: 0.9, ARS: 1000 } };

import { POST } from '../route';

function bulkRequest(body: unknown) {
  return new NextRequest('http://localhost/api/bulk', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...googleHeaders() },
    body: JSON.stringify(body),
  });
}

const product: InAppProduct = {
  packageName: 'com.example.app',
  sku: 'coins_100',
  status: 'active',
  purchaseType: 'managedUser',
  defaultLanguage: 'en-US',
  listings: {},
  defaultPrice: { currencyCode: 'USD', units: '12' },
  prices: {
    US: { currencyCode: 'USD', units: '12' },
    JP: { currencyCode: 'JPY', units: '1234' },
  },
};

beforeEach(() => {
  getInAppProduct.mockReset();
  updateInAppProductPrices.mockReset();
  getSubscription.mockReset();
  updateBasePlanPrices.mockReset();
  fetchLiveRegions.mockReset();
  fetchLiveRegions.mockResolvedValue({ currencies: {} });
  getExchangeRates.mockReset();
  getExchangeRates.mockResolvedValue(rates);
});

describe('POST /api/bulk', () => {
  const twoPlanSubscription = {
    productId: 'premium',
    basePlans: [
      {
        basePlanId: 'monthly',
        regionalConfigs: [{ regionCode: 'US', price: { currencyCode: 'USD', units: '10' } }],
      },
      {
        basePlanId: 'yearly',
        regionalConfigs: [{ regionCode: 'US', price: { currencyCode: 'USD', units: '100' } }],
      },
    ],
  };

  it('expands a subscription without basePlanId to every base plan', async () => {
    getSubscription.mockResolvedValue(twoPlanSubscription);
    updateBasePlanPrices.mockResolvedValue({});

    const response = await POST(
      bulkRequest({
        items: [{ type: 'subscription', id: 'premium' }],
        operation: { type: 'percentage', value: 10 },
        targetRegions: ['US'],
        expectedPrices: { 'premium/monthly': { US: 'USD 10' }, 'premium/yearly': { US: 'USD 100' } },
      })
    );
    const body = await response.json();

    expect(body.success).toBe(true);
    expect(body.total).toBe(2);
    expect(body.successful).toBe(2);
    expect(body.results.map((r: { basePlanId: string }) => r.basePlanId)).toEqual([
      'monthly',
      'yearly',
    ]);
    expect(getSubscription).toHaveBeenCalledTimes(1);
    expect(updateBasePlanPrices.mock.calls.map((c) => c[3])).toEqual(['monthly', 'yearly']);
    expect(updateBasePlanPrices.mock.calls[0][4][0].price).toEqual({
      currencyCode: 'USD',
      units: '11',
      nanos: undefined,
    });
  });

  it('previews and writes a percentage result rounded to the currency scale (USD 9.99 +10% -> USD 10.99)', async () => {
    getInAppProduct.mockResolvedValue({ ...product, prices: { US: { currencyCode: 'USD', units: '9', nanos: 990000000 } } });
    updateInAppProductPrices.mockResolvedValue({});
    const request = {
      items: [{ type: 'product', id: 'coins_100' }],
      operation: { type: 'percentage', value: 10 },
      targetRegions: ['US'],
    };

    const preview = await (await POST(bulkRequest({ ...request, dryRun: true }))).json();
    expect(preview.results[0].changes).toEqual([{ regionCode: 'US', oldPrice: 'USD 9.99', newPrice: 'USD 10.99' }]);

    await POST(bulkRequest({ ...request, expectedPrices: { coins_100: { US: 'USD 9.99' } } }));
    expect(updateInAppProductPrices.mock.calls[0][3]).toEqual({ US: { currencyCode: 'USD', units: '10', nanos: 990000000 } });
  });

  it('reports each expanded base plan separately when one fails', async () => {
    getSubscription.mockResolvedValue(twoPlanSubscription);
    updateBasePlanPrices
      .mockRejectedValueOnce(new Error('boom'))
      .mockResolvedValueOnce({});

    const response = await POST(
      bulkRequest({
        items: [{ type: 'subscription', id: 'premium' }],
        operation: { type: 'percentage', value: 10 },
        targetRegions: ['US'],
        expectedPrices: { 'premium/monthly': { US: 'USD 10' }, 'premium/yearly': { US: 'USD 100' } },
      })
    );
    const body = await response.json();

    expect(body.success).toBe(false);
    expect(body.failed).toBe(1);
    expect(body.successful).toBe(1);
    expect(body.results[0]).toMatchObject({ basePlanId: 'monthly', success: false, committed: false });
    expect(body.results[1]).toMatchObject({ basePlanId: 'yearly', success: true, committed: true });
  });

  it('stops expanding base plans after a failure when stopOnFailure is set', async () => {
    getSubscription.mockResolvedValue(twoPlanSubscription);
    updateBasePlanPrices.mockRejectedValueOnce(new Error('boom'));

    const response = await POST(
      bulkRequest({
        items: [{ type: 'subscription', id: 'premium' }],
        operation: { type: 'percentage', value: 10 },
        targetRegions: ['US'],
        expectedPrices: { 'premium/monthly': { US: 'USD 10' }, 'premium/yearly': { US: 'USD 100' } },
        stopOnFailure: true,
      })
    );
    const body = await response.json();

    expect(body.stoppedEarly).toBe(true);
    expect(updateBasePlanPrices).toHaveBeenCalledTimes(1);
    expect(body.results[1]).toMatchObject({
      basePlanId: 'yearly',
      success: false,
      error: expect.stringMatching(/Skipped/),
    });
  });

  it('fails a subscription without base plans instead of skipping it', async () => {
    getSubscription.mockResolvedValue({ productId: 'premium', basePlans: [] });

    const response = await POST(
      bulkRequest({
        items: [{ type: 'subscription', id: 'premium' }],
        operation: { type: 'percentage', value: 10 },
        targetRegions: ['US'],
        expectedPrices: {},
      })
    );
    const body = await response.json();

    expect(body.success).toBe(false);
    expect(body.results[0]).toMatchObject({
      id: 'premium',
      success: false,
      error: 'Subscription has no base plans',
    });
    expect(updateBasePlanPrices).not.toHaveBeenCalled();
  });

  it('is not successful overall when any item failed', async () => {
    getInAppProduct.mockResolvedValue(product);
    updateInAppProductPrices.mockResolvedValue(product);
    getSubscription.mockResolvedValue(null);

    const response = await POST(
      bulkRequest({
        items: [
          { type: 'product', id: 'coins_100' },
          { type: 'subscription', id: 'premium' },
        ],
        operation: { type: 'percentage', value: 10 },
        targetRegions: ['US'],
        expectedPrices: { coins_100: { US: 'USD 12' } },
      })
    );
    const body = await response.json();

    expect(body.success).toBe(false);
    expect(body.successful).toBe(1);
    expect(body.failed).toBe(1);
    expect(body.results[1].error).toBe('Subscription not found');
  });

  it('reports regions without an existing price as skipped with a reason', async () => {
    getInAppProduct.mockResolvedValue(product);
    updateInAppProductPrices.mockResolvedValue(product);

    const response = await POST(
      bulkRequest({
        items: [{ type: 'product', id: 'coins_100' }],
        operation: { type: 'percentage', value: 10 },
        targetRegions: ['US', 'DE'],
        expectedPrices: { coins_100: { US: 'USD 12' } },
      })
    );
    const body = await response.json();

    expect(body.success).toBe(true);
    expect(body.skippedRegions).toBe(1);
    expect(body.results[0].skippedRegions).toEqual([
      { regionCode: 'DE', reason: expect.stringMatching(/No existing price/), code: 'NO_PRICE' },
    ]);
    expect(Object.keys(updateInAppProductPrices.mock.calls[0][3])).toEqual(['US']);
  });

  it('fails an item when every target region was skipped', async () => {
    getInAppProduct.mockResolvedValue(product);

    const response = await POST(
      bulkRequest({
        items: [{ type: 'product', id: 'coins_100' }],
        operation: { type: 'percentage', value: 10 },
        targetRegions: ['DE', 'FR'],
        expectedPrices: {},
      })
    );
    const body = await response.json();

    expect(body.success).toBe(false);
    expect(body.successful).toBe(0);
    expect(body.results[0].success).toBe(false);
    expect(body.results[0].skippedRegions).toHaveLength(2);
    expect(updateInAppProductPrices).not.toHaveBeenCalled();
  });

  it('round operation never raises a price and respects JPY', async () => {
    getInAppProduct.mockResolvedValue(product);
    updateInAppProductPrices.mockResolvedValue(product);

    await POST(
      bulkRequest({
        items: [{ type: 'product', id: 'coins_100' }],
        operation: { type: 'round', roundTo: 0.99 },
        targetRegions: ['US', 'JP'],
        expectedPrices: { coins_100: { US: 'USD 12', JP: 'JPY 1234' } },
      })
    );

    const sent = updateInAppProductPrices.mock.calls[0][3];
    expect(sent.US).toEqual({ currencyCode: 'USD', units: '11', nanos: 990_000_000 });
    expect(sent.JP).toEqual({ currencyCode: 'JPY', units: '1190', nanos: undefined });
  });

  it('uses the same price maths for subscription base plans', async () => {
    getSubscription.mockResolvedValue({
      productId: 'premium',
      basePlans: [
        {
          basePlanId: 'monthly',
          regionalConfigs: [{ regionCode: 'US', price: { currencyCode: 'USD', units: '12' } }],
        },
      ],
    });
    updateBasePlanPrices.mockResolvedValue({});

    const response = await POST(
      bulkRequest({
        items: [{ type: 'subscription', id: 'premium', basePlanId: 'monthly' }],
        operation: { type: 'round', roundTo: 0.99 },
        targetRegions: ['US'],
        expectedPrices: { 'premium/monthly': { US: 'USD 12' } },
      })
    );
    const body = await response.json();

    expect(body.success).toBe(true);
    expect(updateBasePlanPrices.mock.calls[0][4]).toEqual([
      { regionCode: 'US', price: { currencyCode: 'USD', units: '11', nanos: 990_000_000 } },
    ]);
  });

  describe('preview first', () => {
    const base = { items: [{ type: 'product', id: 'coins_100' }], operation: { type: 'percentage', value: 10 }, targetRegions: ['US', 'JP'] };

    it('dryRun returns every change with exact old and new prices and writes nothing', async () => {
      getInAppProduct.mockResolvedValue({ ...product, prices: { US: { currencyCode: 'USD', units: '9', nanos: 990_000_000 }, JP: { currencyCode: 'JPY', units: '1234' } } });
      const body = await (await POST(bulkRequest({ ...base, dryRun: true }))).json();
      expect(body).toMatchObject({ dryRun: true, success: true, committed: 0 });
      expect(body.results[0]).toMatchObject({ id: 'coins_100', success: true, committed: false });
      expect(body.results[0].changes).toEqual([
        { regionCode: 'US', oldPrice: 'USD 9.99', newPrice: 'USD 10.99' },
        { regionCode: 'JP', oldPrice: 'JPY 1234', newPrice: 'JPY 1357' },
      ]);
      expect(updateInAppProductPrices).not.toHaveBeenCalled();
    });

    it('refuses to write without the preview it confirms', async () => {
      const res = await POST(bulkRequest(base));
      expect(res.status).toBe(400);
      expect((await res.json()).error).toMatch(/Preview first/);
      expect(getInAppProduct).not.toHaveBeenCalled();
    });

    it('never skips a changed or unpreviewed region: the item is held back for review, with its fresh changes', async () => {
      getInAppProduct.mockResolvedValue(product);
      updateInAppProductPrices.mockResolvedValue(product);
      const body = await (await POST(bulkRequest({ ...base, targetRegions: ['US', 'JP'], expectedPrices: { coins_100: { US: 'USD 11' } } }))).json();
      expect(updateInAppProductPrices).not.toHaveBeenCalled();
      expect(body).toMatchObject({ success: false, committed: 0, needsReview: 1, skippedRegions: 0 });
      expect(body.results[0]).toMatchObject({ id: 'coins_100', success: false, committed: false, needsReview: true, code: 'PRICE_CHANGED', error: expect.stringMatching(/^PRICE_CHANGED: .*Nothing was written for this item/) });
      expect(body.results[0].skippedRegions).toBeUndefined();
      expect(body.results[0].reviewRegions).toEqual([
        { regionCode: 'US', code: 'PRICE_CHANGED', previewed: 'USD 11', oldPrice: 'USD 12', newPrice: 'USD 13.2' },
        { regionCode: 'JP', code: 'NOT_PREVIEWED', oldPrice: 'JPY 1234', newPrice: 'JPY 1357' },
      ]);
      // The whole item's fresh preview, so the review can show every region again
      expect(body.results[0].changes).toEqual([
        { regionCode: 'US', oldPrice: 'USD 12', newPrice: 'USD 13.2' },
        { regionCode: 'JP', oldPrice: 'JPY 1234', newPrice: 'JPY 1357' },
      ]);
    });

    it('holds back only the item that changed; the others are written', async () => {
      getInAppProduct.mockImplementation(async (_t: unknown, _p: unknown, sku: string) => ({ ...product, sku }));
      updateInAppProductPrices.mockResolvedValue(product);
      const body = await (
        await POST(
          bulkRequest({
            ...base,
            items: [{ type: 'product', id: 'coins_100' }, { type: 'product', id: 'coins_200' }],
            targetRegions: ['US'],
            expectedPrices: { coins_100: { US: 'USD 12' }, coins_200: { US: 'USD 10' } },
          })
        )
      ).json();
      expect(updateInAppProductPrices).toHaveBeenCalledTimes(1);
      expect(updateInAppProductPrices.mock.calls[0][2]).toBe('coins_100');
      expect(body).toMatchObject({ success: false, committed: 1, successful: 1, failed: 1, needsReview: 1 });
      expect(body.results.map((r: { id: string; needsReview?: boolean }) => [r.id, r.needsReview ?? false])).toEqual([
        ['coins_100', false],
        ['coins_200', true],
      ]);
    });

    it('writes the previewed regions when they still match', async () => {
      getInAppProduct.mockResolvedValue(product);
      updateInAppProductPrices.mockResolvedValue(product);
      const body = await (await POST(bulkRequest({ ...base, expectedPrices: { coins_100: { US: 'USD 12', JP: 'JPY 1234' } } }))).json();
      expect(body).toMatchObject({ success: true, committed: 1 });
      expect(updateInAppProductPrices.mock.calls[0][3]).toEqual({
        US: { currencyCode: 'USD', units: '13', nanos: 200_000_000 },
        JP: { currencyCode: 'JPY', units: '1357', nanos: undefined },
      });
    });
  });

  describe('fixed prices', () => {
    it('are converted into each other billing currency with the day\'s rate, rounded, with a warning per converted region', async () => {
      getInAppProduct.mockResolvedValue(product);
      const body = await (
        await POST(bulkRequest({ items: [{ type: 'product', id: 'coins_100' }], operation: { type: 'fixed', value: 9.99, currency: 'USD' }, targetRegions: ['US', 'JP'], dryRun: true }))
      ).json();
      // 9.99 x 150 = 1498.5 JPY -> nearest price ending (default nearest-99): 1490
      expect(body.results[0].changes).toEqual([
        { regionCode: 'US', oldPrice: 'USD 12', newPrice: 'USD 9.99' },
        { regionCode: 'JP', oldPrice: 'JPY 1234', newPrice: 'JPY 1490' },
      ]);
      expect(body.results[0].skippedRegions).toBeUndefined();
      expect(body.results[0].warnings).toEqual([
        {
          regionCode: 'JP',
          code: 'CONVERTED_FIXED_PRICE',
          rate: 150,
          source: 'live',
          from: 'USD',
          to: 'JPY',
          message: 'JP: USD 9.99 converted to JPY at 150 JPY per USD (exchange rates of 2025-12-14), rounded to the nearest price ending: JPY 1490',
        },
      ]);
      expect(body.exchangeRates).toEqual({ timestamp: RATES_TIMESTAMP, date: '2025-12-14', used: { 'JP:JPY': expect.any(String) } });
      expect(getExchangeRates).toHaveBeenCalledTimes(1);
    });

    it('round a converted amount the way the request asks (round-up, none)', async () => {
      getInAppProduct.mockResolvedValue({ ...product, prices: { ...product.prices, DE: { currencyCode: 'EUR', units: '11' } } });
      const newPrices = async (rounding: string) =>
        (
          await (
            await POST(bulkRequest({ items: [{ type: 'product', id: 'coins_100' }], operation: { type: 'fixed', value: 9.99, currency: 'USD', rounding }, targetRegions: ['DE', 'JP'], dryRun: true }))
          ).json()
        ).results[0].changes.map((c: { newPrice: string }) => c.newPrice);
      // 9.99 x 0.9 = 8.991 EUR; 9.99 x 150 = 1498.5 JPY
      expect(await newPrices('round-up')).toEqual(['EUR 8.99', 'JPY 1590']);
      expect(await newPrices('none')).toEqual(['EUR 8.99', 'JPY 1499']);
      expect(await newPrices('nearest-99')).toEqual(['EUR 8.99', 'JPY 1490']);
      // x9 endings (GitHub PR #12); JPY as nearest-99 / round-up
      expect(await newPrices('nearest-x9')).toEqual(['EUR 8.99', 'JPY 1490']);
      expect(await newPrices('round-up-x9')).toEqual(['EUR 9.09', 'JPY 1590']);
      for (const rounding of ['nearest-x9', 'round-up-x9']) {
        const res = await POST(bulkRequest({ items: [{ type: 'product', id: 'coins_100' }], operation: { type: 'fixed', value: 9.99, currency: 'USD', rounding }, targetRegions: ['JP'], dryRun: true }));
        expect((await res.json()).results[0].warnings[0].message).toContain(rounding === 'nearest-x9' ? 'rounded to the nearest price ending in 9' : 'rounded up to a price ending in 9');
      }
      const bad = await POST(bulkRequest({ items: [{ type: 'product', id: 'coins_100' }], operation: { type: 'fixed', value: 9.99, currency: 'USD', rounding: 'nearest-tier' }, targetRegions: ['JP'], dryRun: true }));
      expect(bad.status).toBe(400);
    });

    it('in a single currency read no exchange rates', async () => {
      getInAppProduct.mockResolvedValue(product);
      const body = await (
        await POST(bulkRequest({ items: [{ type: 'product', id: 'coins_100' }], operation: { type: 'fixed', value: 9.99, currency: 'USD' }, targetRegions: ['US'], dryRun: true }))
      ).json();
      expect(body.results[0].warnings).toBeUndefined();
      expect(body.exchangeRates).toBeUndefined();
      const percentage = await POST(bulkRequest({ items: [{ type: 'product', id: 'coins_100' }], operation: { type: 'percentage', value: 10 }, targetRegions: ['US'], dryRun: true }));
      expect(percentage.status).toBe(200);
      expect(getExchangeRates).toHaveBeenCalledTimes(1); // the fixed request only
    });

    it('refuse the item, never a 1.0 rate, when a region\'s currency has no rate (MISSING_EXCHANGE_RATE)', async () => {
      getInAppProduct.mockResolvedValue({ ...product, prices: { ...product.prices, XX: { currencyCode: 'XYZ', units: '5' } } });
      const body = await (
        await POST(bulkRequest({ items: [{ type: 'product', id: 'coins_100' }], operation: { type: 'fixed', value: 9.99, currency: 'USD' }, targetRegions: ['US', 'JP', 'XX'], dryRun: true }))
      ).json();
      expect(body.results[0]).toMatchObject({ success: false, committed: false, error: expect.stringMatching(/^MISSING_EXCHANGE_RATE: .*XX \(XYZ\).*Nothing was written/) });
      expect(body.results[0].skippedRegions).toBeUndefined();
    });

    it('without the live rates use Google Play\'s own conversion, then the fallback rates, with a warning naming the source', async () => {
      getExchangeRates.mockRejectedValue(new Error('upstream down'));
      fetchLiveRegions.mockResolvedValue({ currencies: { BR: 'BRL', JP: 'JPY' }, usdRates: { BR: { currency: 'BRL', unitsPerUsd: 5.5 } } });
      getInAppProduct.mockResolvedValue({ ...product, prices: { ...product.prices, BR: { currencyCode: 'BRL', units: '50' } } });
      const body = await (
        await POST(bulkRequest({ items: [{ type: 'product', id: 'coins_100' }], operation: { type: 'fixed', value: 9.99, currency: 'USD', rounding: 'none' }, targetRegions: ['US', 'JP', 'BR'], dryRun: true }))
      ).json();
      expect(body.results[0]).toMatchObject({ success: true });
      // BR: Play's conversion (9.99 x 5.5 = 54.945); JP: built-in fallback (9.99 x 154.9 = 1547.451)
      expect(body.results[0].changes).toEqual([
        { regionCode: 'US', oldPrice: 'USD 12', newPrice: 'USD 9.99' },
        { regionCode: 'JP', oldPrice: 'JPY 1234', newPrice: 'JPY 1547' },
        { regionCode: 'BR', oldPrice: 'BRL 50', newPrice: 'BRL 54.95' },
      ]);
      const warnings = body.results[0].warnings.filter((w: { code: string }) => w.code === 'CONVERTED_FIXED_PRICE');
      expect(warnings.map((w: { regionCode: string; source: string; rate: number }) => [w.regionCode, w.source, w.rate])).toEqual([
        ['JP', 'fallback', 154.9],
        ['BR', 'store', 5.5],
      ]);
      expect(warnings[0].message).toMatch(/^JP: USD 9\.99 converted to JPY at 154\.9 JPY per USD \(no live exchange rate for JPY; PricingKit's built-in fallback rate \(\d{4}-\d{2}-\d{2}\)\)/);
      expect(warnings[1].message).toMatch(/^BR: USD 9\.99 converted to BRL at 5\.5 BRL per USD \(no live exchange rate for BRL; Google Play's own price conversion\)/);
      expect(body.exchangeRates).toEqual({ used: { 'JP:JPY': expect.any(String), 'BR:BRL': expect.any(String) } });
    });

    it('prefer a live rate to Play\'s conversion, and Play\'s conversion to the fallback rates', async () => {
      fetchLiveRegions.mockResolvedValue({ currencies: {}, usdRates: { JP: { currency: 'JPY', unitsPerUsd: 140 }, BR: { currency: 'BRL', unitsPerUsd: 5.5 } } });
      getInAppProduct.mockResolvedValue({ ...product, prices: { ...product.prices, BR: { currencyCode: 'BRL', units: '50' } } });
      const body = await (
        await POST(bulkRequest({ items: [{ type: 'product', id: 'coins_100' }], operation: { type: 'fixed', value: 9.99, currency: 'USD' }, targetRegions: ['JP', 'BR'], dryRun: true }))
      ).json();
      const warnings = body.results[0].warnings.filter((w: { code: string }) => w.code === 'CONVERTED_FIXED_PRICE');
      expect(warnings.map((w: { regionCode: string; source: string; rate: number }) => [w.regionCode, w.source, w.rate])).toEqual([
        ['JP', 'live', 150],
        ['BR', 'store', 5.5],
      ]);
      expect(body.exchangeRates).toMatchObject({ timestamp: RATES_TIMESTAMP, date: '2025-12-14' });
    });

    it('convert from a currency without a live rate through its own fallback / store rate too', async () => {
      getExchangeRates.mockRejectedValue(new Error('upstream down'));
      fetchLiveRegions.mockResolvedValue({ currencies: {}, usdRates: { DE: { currency: 'EUR', unitsPerUsd: 0.8 } } });
      getInAppProduct.mockResolvedValue(product);
      const body = await (
        await POST(bulkRequest({ items: [{ type: 'product', id: 'coins_100' }], operation: { type: 'fixed', value: 8, currency: 'EUR', rounding: 'none' }, targetRegions: ['US'], dryRun: true }))
      ).json();
      // EUR 8 / 0.8 = USD 10, at Play's EUR conversion
      expect(body.results[0].changes).toEqual([{ regionCode: 'US', oldPrice: 'USD 12', newPrice: 'USD 10' }]);
      expect(body.results[0].warnings[0]).toMatchObject({ source: 'store', message: expect.stringMatching(/no live exchange rate for EUR; Google Play's own price conversion/) });
    });

    it('refuse an item only when no source has a rate, naming every source tried', async () => {
      getExchangeRates.mockRejectedValue(new Error('upstream down'));
      fetchLiveRegions.mockResolvedValue({ currencies: {}, usdRates: { BR: { currency: 'BRL', unitsPerUsd: 5.5 } } });
      getInAppProduct.mockResolvedValue({ ...product, prices: { ...product.prices, XX: { currencyCode: 'XYZ', units: '5' } } });
      const body = await (
        await POST(bulkRequest({ items: [{ type: 'product', id: 'coins_100' }], operation: { type: 'fixed', value: 9.99, currency: 'USD' }, targetRegions: ['US', 'JP', 'XX'], dryRun: true }))
      ).json();
      expect(body.results[0]).toMatchObject({ success: false, error: expect.stringMatching(/^MISSING_EXCHANGE_RATE: no exchange rate to convert USD for XX \(XYZ\) in the live exchange rates, Google Play's own price conversion or PricingKit's built-in fallback rates/) });
    });

    it('write the converted price only against the preview\'s rates (RATES_CHANGED otherwise)', async () => {
      getInAppProduct.mockResolvedValue(product);
      updateInAppProductPrices.mockResolvedValue({});
      const request = { items: [{ type: 'product', id: 'coins_100' }], operation: { type: 'fixed', value: 9.99, currency: 'USD' }, targetRegions: ['US', 'JP'] };
      const expectedPrices = { coins_100: { US: 'USD 12', JP: 'JPY 1234' } };
      const preview = await (await POST(bulkRequest({ ...request, dryRun: true }))).json();
      const used = preview.exchangeRates.used;
      expect(Object.keys(used)).toEqual(['JP:JPY']);

      // Not sent, or the rates moved since (a new day's table)
      for (const exchangeRatesUsed of [undefined, { 'JP:JPY': used['JP:JPY'].replace(/^[^|]+/, '149') }]) {
        const body = await (await POST(bulkRequest({ ...request, expectedPrices, exchangeRatesUsed }))).json();
        expect(body.results[0]).toMatchObject({ success: false, committed: false, error: expect.stringMatching(/^RATES_CHANGED: .*preview again/) });
      }
      expect(updateInAppProductPrices).not.toHaveBeenCalled();

      const body = await (await POST(bulkRequest({ ...request, expectedPrices, exchangeRatesUsed: used }))).json();
      expect(body.results[0]).toMatchObject({ success: true, committed: true });
      expect(updateInAppProductPrices.mock.calls[0][3]).toEqual({
        US: { currencyCode: 'USD', units: '9', nanos: 990_000_000 },
        JP: { currencyCode: 'JPY', units: '1490' },
      });
    });

    it('hold a changed price back for review before RATES_CHANGED (the new preview brings new rates), after MISSING_EXCHANGE_RATE', async () => {
      getInAppProduct.mockResolvedValue(product);
      const request = { items: [{ type: 'product', id: 'coins_100' }], operation: { type: 'fixed', value: 9.99, currency: 'USD' }, targetRegions: ['US', 'JP'] };
      // JP changed since the preview and no rates sent back: review again, not RATES_CHANGED
      const changed = await (await POST(bulkRequest({ ...request, expectedPrices: { coins_100: { US: 'USD 12', JP: 'JPY 1000' } } }))).json();
      expect(changed.results[0]).toMatchObject({ success: false, committed: false, needsReview: true, code: 'PRICE_CHANGED' });
      expect(changed.results[0].reviewRegions).toEqual([{ regionCode: 'JP', code: 'PRICE_CHANGED', previewed: 'JPY 1000', oldPrice: 'JPY 1234', newPrice: 'JPY 1490' }]);

      // A region with no rate anywhere can't be fixed by a new preview: refused, not held for review
      getInAppProduct.mockResolvedValue({ ...product, prices: { ...product.prices, XX: { currencyCode: 'XYZ', units: '5' } } });
      const missing = await (
        await POST(bulkRequest({ ...request, targetRegions: ['US', 'JP', 'XX'], expectedPrices: { coins_100: { US: 'USD 12', JP: 'JPY 1000' } } }))
      ).json();
      expect(missing.results[0]).toMatchObject({ success: false, error: expect.stringMatching(/^MISSING_EXCHANGE_RATE/) });
      expect(missing.results[0].needsReview).toBeUndefined();
      expect(updateInAppProductPrices).not.toHaveBeenCalled();
    });

    it('refuse a write whose store or fallback rate differs from the preview\'s (RATES_CHANGED)', async () => {
      getExchangeRates.mockRejectedValue(new Error('upstream down'));
      fetchLiveRegions.mockResolvedValue({ currencies: {}, usdRates: { JP: { currency: 'JPY', unitsPerUsd: 140 } } });
      getInAppProduct.mockResolvedValue(product);
      updateInAppProductPrices.mockResolvedValue({});
      const request = { items: [{ type: 'product', id: 'coins_100' }], operation: { type: 'fixed', value: 9.99, currency: 'USD' }, targetRegions: ['US', 'JP'] };
      const expectedPrices = { coins_100: { US: 'USD 12', JP: 'JPY 1234' } };
      const used = (await (await POST(bulkRequest({ ...request, dryRun: true }))).json()).exchangeRates.used;

      // Play's conversion moved
      fetchLiveRegions.mockResolvedValue({ currencies: {}, usdRates: { JP: { currency: 'JPY', unitsPerUsd: 141 } } });
      let body = await (await POST(bulkRequest({ ...request, expectedPrices, exchangeRatesUsed: used }))).json();
      expect(body.results[0]).toMatchObject({ success: false, error: expect.stringMatching(/^RATES_CHANGED/) });
      // Play's conversion gone: the fallback rate now, another source
      fetchLiveRegions.mockResolvedValue({ currencies: {} });
      body = await (await POST(bulkRequest({ ...request, expectedPrices, exchangeRatesUsed: used }))).json();
      expect(body.results[0]).toMatchObject({ success: false, error: expect.stringMatching(/^RATES_CHANGED/) });
      // The live rates back: same day, but another source than the preview's
      getExchangeRates.mockResolvedValue(rates);
      body = await (await POST(bulkRequest({ ...request, expectedPrices, exchangeRatesUsed: used }))).json();
      expect(body.results[0]).toMatchObject({ success: false, error: expect.stringMatching(/^RATES_CHANGED/) });
      expect(updateInAppProductPrices).not.toHaveBeenCalled();

      fetchLiveRegions.mockResolvedValue({ currencies: {}, usdRates: { JP: { currency: 'JPY', unitsPerUsd: 140 } } });
      getExchangeRates.mockRejectedValue(new Error('upstream down'));
      body = await (await POST(bulkRequest({ ...request, expectedPrices, exchangeRatesUsed: used }))).json();
      expect(body.results[0]).toMatchObject({ success: true, committed: true });
    });

    it('converted below Google Play\'s minimum are raised to it, with both warnings', async () => {
      getInAppProduct.mockResolvedValue(product);
      const body = await (
        await POST(bulkRequest({ items: [{ type: 'product', id: 'coins_100' }], operation: { type: 'fixed', value: 0.01, currency: 'USD', rounding: 'none' }, targetRegions: ['JP'], dryRun: true }))
      ).json();
      expect(body.results[0].warnings.map((w: { code: string }) => w.code)).toEqual(['CONVERTED_FIXED_PRICE', 'RAISED_TO_STORE_MINIMUM']);
    });

    it('rounded to an x9 ending are still raised to Google Play\'s minimum (PRI-184)', async () => {
      getInAppProduct.mockResolvedValue(product);
      for (const rounding of ['nearest-x9', 'round-up-x9']) {
        const body = await (
          await POST(bulkRequest({ items: [{ type: 'product', id: 'coins_100' }], operation: { type: 'fixed', value: 0.01, currency: 'USD', rounding }, targetRegions: ['JP'], dryRun: true }))
        ).json();
        expect(body.results[0].warnings.map((w: { code: string }) => w.code), rounding).toEqual(['CONVERTED_FIXED_PRICE', 'RAISED_TO_STORE_MINIMUM']);
      }
    });

    it('converted from a tiny amount never become 0 or jump to a price ending far above it, with a warning (PRI-203)', async () => {
      // XX billed in EUR: not in Play's range table, so nothing raises a 0
      getInAppProduct.mockResolvedValue({ ...product, prices: { XX: { currencyCode: 'EUR', units: '5' } } });
      const preview = async (value: number, currency: string, rounding: string) =>
        (
          await (
            await POST(bulkRequest({ items: [{ type: 'product', id: 'coins_100' }], operation: { type: 'fixed', value, currency, rounding }, targetRegions: ['XX'], dryRun: true }))
          ).json()
        ).results[0];
      // ARS 1 x 0.9 / 1000 = EUR 0.0009: rounds to 0 -> one cent
      const none = await preview(1, 'ARS', 'none');
      expect(none.changes).toEqual([{ regionCode: 'XX', oldPrice: 'EUR 5', newPrice: 'EUR 0.01' }]);
      expect(none.warnings.map((w: { code: string }) => w.code)).toEqual(['CONVERTED_FIXED_PRICE', 'CONVERTED_PRICE_ADJUSTED']);
      expect(none.warnings[1].message).toBe("XX: ARS 1 converted to EUR rounds to 0, so it is set to EUR 0.01, the currency's smallest unit");
      // JPY 50 = EUR 0.30: below the smallest price ending (0.99), so not raised to it
      const charm = await preview(50, 'JPY', 'nearest-99');
      expect(charm.changes).toEqual([{ regionCode: 'XX', oldPrice: 'EUR 5', newPrice: 'EUR 0.3' }]);
      expect(charm.warnings[1]).toMatchObject({ regionCode: 'XX', code: 'CONVERTED_PRICE_ADJUSTED' });
      expect(charm.warnings[1].message).toBe('XX: JPY 50 converted to EUR is below the smallest price ending (EUR 0.99), so it is rounded up to the decimals instead: EUR 0.3');
      // x9 endings start at 0.09: JPY 50 = EUR 0.30 -> 0.29; JPY 10 = EUR 0.06 is below it
      expect((await preview(50, 'JPY', 'nearest-x9')).changes).toEqual([{ regionCode: 'XX', oldPrice: 'EUR 5', newPrice: 'EUR 0.29' }]);
      const x9 = await preview(10, 'JPY', 'round-up-x9');
      expect(x9.changes).toEqual([{ regionCode: 'XX', oldPrice: 'EUR 5', newPrice: 'EUR 0.06' }]);
      expect(x9.warnings[1].message).toBe('XX: JPY 10 converted to EUR is below the smallest price ending (EUR 0.09), so it is rounded up to the decimals instead: EUR 0.06');
    });

    it('need a currency and a value of 0 or more', async () => {
      for (const operation of [{ type: 'fixed', value: 9.99 }, { type: 'fixed', value: -1, currency: 'USD' }, { type: 'fixed', currency: 'USD' }]) {
        const res = await POST(bulkRequest({ items: [{ type: 'product', id: 'coins_100' }], operation, targetRegions: ['US'], dryRun: true }));
        expect(res.status, JSON.stringify(operation)).toBe(400);
      }
    });

    it('are refused with more decimals than the currency has, never rounded (USD 4.999, JPY 100.5)', async () => {
      getInAppProduct.mockResolvedValue(product);
      for (const [value, currency, message] of [[4.999, 'USD', /USD has 2 decimals/], [100.5, 'JPY', /JPY has no decimals/]] as const) {
        const res = await POST(bulkRequest({ items: [{ type: 'product', id: 'coins_100' }], operation: { type: 'fixed', value, currency }, targetRegions: ['US', 'JP'], dryRun: true }));
        expect(res.status, currency).toBe(400);
        const body = await res.json();
        expect(body.details).toEqual([expect.objectContaining({ path: ['operation', 'value'], message: expect.stringMatching(message) })]);
      }
      expect(getInAppProduct).not.toHaveBeenCalled();
    });

    it('in a zero-decimal currency are written as whole amounts', async () => {
      getInAppProduct.mockResolvedValue(product);
      const body = await (
        await POST(bulkRequest({ items: [{ type: 'product', id: 'coins_100' }], operation: { type: 'fixed', value: 480, currency: 'JPY' }, targetRegions: ['JP'], dryRun: true }))
      ).json();
      expect(body.results[0].changes).toEqual([{ regionCode: 'JP', oldPrice: 'JPY 1234', newPrice: 'JPY 480' }]);
    });

    it('accept amounts above 10000 (ordinary prices in IDR, KRW, VND, ...)', async () => {
      getInAppProduct.mockResolvedValue({ ...product, prices: { ID: { currencyCode: 'IDR', units: '12000' } } });
      const res = await POST(bulkRequest({ items: [{ type: 'product', id: 'coins_100' }], operation: { type: 'fixed', value: 15000, currency: 'IDR' }, targetRegions: ['ID'], dryRun: true }));
      expect(res.status).toBe(200);
      expect((await res.json()).results[0].changes).toEqual([{ regionCode: 'ID', oldPrice: 'IDR 12000', newPrice: 'IDR 15000' }]);
    });

    it('refuse amounts above the sanity limit', async () => {
      const res = await POST(bulkRequest({ items: [{ type: 'product', id: 'coins_100' }], operation: { type: 'fixed', value: 1_000_000_001, currency: 'IDR' }, targetRegions: ['ID'], dryRun: true }));
      expect(res.status).toBe(400);
      expect(getInAppProduct).not.toHaveBeenCalled();
    });

    it('refuse an amount over the limit with too many decimals', async () => {
      const res = await POST(bulkRequest({ items: [{ type: 'product', id: 'coins_100' }], operation: { type: 'fixed', value: 1_000_000_000.555, currency: 'USD' }, targetRegions: ['US'], dryRun: true }));
      expect(res.status).toBe(400);
      expect(getInAppProduct).not.toHaveBeenCalled();
    });
  });

  it('limits a percentage change to -99..10000', async () => {
    for (const value of [-100, 10001]) {
      const res = await POST(bulkRequest({ items: [{ type: 'product', id: 'coins_100' }], operation: { type: 'percentage', value }, targetRegions: ['US'], dryRun: true }));
      expect(res.status, String(value)).toBe(400);
    }
    getInAppProduct.mockResolvedValue(product);
    const res = await POST(bulkRequest({ items: [{ type: 'product', id: 'coins_100' }], operation: { type: 'percentage', value: 10000 }, targetRegions: ['US'], dryRun: true }));
    expect(res.status).toBe(200);
  });

  it('validates product IDs, base plan IDs and regions', async () => {
    for (const body of [
      { items: [{ type: 'product', id: '..' }], operation: { type: 'percentage', value: 1 }, targetRegions: ['US'], dryRun: true },
      { items: [{ type: 'subscription', id: 'premium', basePlanId: '../x' }], operation: { type: 'percentage', value: 1 }, targetRegions: ['US'], dryRun: true },
      { items: [{ type: 'product', id: 'coins_100' }], operation: { type: 'percentage', value: 1 }, targetRegions: ['constructor'], dryRun: true },
      { items: [{ type: 'product', id: 'coins_100' }], operation: { type: 'percentage', value: 1 }, targetRegions: ['us'], dryRun: true },
    ]) {
      expect((await POST(bulkRequest(body))).status).toBe(400);
    }
    expect(getInAppProduct).not.toHaveBeenCalled();
  });

  describe('each product and base plan once, written only at the previewed price', () => {
    it('deduplicates repeated items and a base plan also covered by its subscription', async () => {
      getInAppProduct.mockResolvedValue(product);
      updateInAppProductPrices.mockResolvedValue(product);
      getSubscription.mockResolvedValue(twoPlanSubscription);
      updateBasePlanPrices.mockResolvedValue({});
      const body = await (
        await POST(
          bulkRequest({
            items: [
              { type: 'product', id: 'coins_100' },
              { type: 'product', id: 'coins_100' },
              { type: 'subscription', id: 'premium' },
              { type: 'subscription', id: 'premium', basePlanId: 'monthly' },
              { type: 'subscription', id: 'premium' },
            ],
            operation: { type: 'percentage', value: 10 },
            targetRegions: ['US'],
            expectedPrices: { coins_100: { US: 'USD 12' }, 'premium/monthly': { US: 'USD 10' }, 'premium/yearly': { US: 'USD 100' } },
          })
        )
      ).json();
      expect(updateInAppProductPrices).toHaveBeenCalledTimes(1);
      expect(updateBasePlanPrices.mock.calls.map((c) => c[3])).toEqual(['monthly', 'yearly']);
      expect(body.results.map((r: { id: string; basePlanId?: string }) => `${r.id}/${r.basePlanId ?? ''}`)).toEqual(['coins_100/', 'premium/monthly', 'premium/yearly']);
      // What was dropped is reported, not silently swallowed
      expect(body.duplicates).toEqual([
        { type: 'product', id: 'coins_100', reason: 'REPEATED_ITEM' },
        { type: 'subscription', id: 'premium', reason: 'REPEATED_ITEM' },
        { type: 'subscription', id: 'premium', basePlanId: 'monthly', reason: 'BASE_PLAN_COVERED' },
      ]);
    });

    it('hands the previewed prices to the write helpers, which re-check them against their own fresh read', async () => {
      getInAppProduct.mockResolvedValue(product);
      updateInAppProductPrices.mockResolvedValue(product);
      getSubscription.mockResolvedValue(twoPlanSubscription);
      updateBasePlanPrices.mockResolvedValue({});
      await POST(
        bulkRequest({
          items: [{ type: 'product', id: 'coins_100' }, { type: 'subscription', id: 'premium', basePlanId: 'yearly' }],
          operation: { type: 'percentage', value: 10 },
          targetRegions: ['US'],
          expectedPrices: { coins_100: { US: 'USD 12' }, 'premium/yearly': { US: 'USD 100' } },
        })
      );
      expect(updateInAppProductPrices.mock.calls[0][6]).toEqual({ expected: { US: { currencyCode: 'USD', units: '12' } } });
      expect(updateBasePlanPrices.mock.calls[0][6]).toEqual({ expected: { US: { currencyCode: 'USD', units: '100' } } });
    });

    it('holds the item back for review (PRICE_CHANGED) when the price moved between this request\'s read and the write', async () => {
      getInAppProduct.mockResolvedValue(product);
      const { assertExpectedPrices } = await import('@/lib/google-play/expected-prices');
      updateInAppProductPrices.mockImplementation(async (...args: unknown[]) => {
        // The helper's own fresh read finds another price
        assertExpectedPrices({ US: { currencyCode: 'USD', units: '13' } }, (args[6] as { expected: Record<string, never> }).expected);
      });
      const body = await (
        await POST(bulkRequest({ items: [{ type: 'product', id: 'coins_100' }], operation: { type: 'percentage', value: 10 }, targetRegions: ['US'], expectedPrices: { coins_100: { US: 'USD 12' } } }))
      ).json();
      expect(body.results[0]).toMatchObject({ success: false, committed: false, needsReview: true, code: 'PRICE_CHANGED', error: expect.stringMatching(/^PRICE_CHANGED/) });
      expect(body.needsReview).toBe(1);
    });
  });
});

describe('POST /api/bulk: a region Play moved to a new billing currency', () => {
  // Play bills AR in USD now; the stored price is still ARS
  const live = { version: '2025/03', currencies: { US: 'USD', AR: 'USD', JP: 'JPY' } };
  const arProduct: InAppProduct = {
    ...product,
    prices: { US: { currencyCode: 'USD', units: '12' }, AR: { currencyCode: 'ARS', units: '9999' } },
  };

  beforeEach(() => {
    fetchLiveRegions.mockResolvedValue(live);
  });

  it('converts AR from ARS at the day\'s rate, applies the percentage and writes it in USD with a warning', async () => {
    getInAppProduct.mockResolvedValue(arProduct);
    updateInAppProductPrices.mockResolvedValue({});
    const request = { items: [{ type: 'product', id: 'coins_100' }], operation: { type: 'percentage', value: 10 }, targetRegions: ['US', 'AR'] };

    const preview = await (await POST(bulkRequest({ ...request, dryRun: true }))).json();
    const result = preview.results[0];
    // ARS 9999 at 1 USD = 1000 ARS = USD 9.999; +10% = USD 10.9989, rounded to USD 11
    expect(result).toMatchObject({
      success: true,
      changes: [
        { regionCode: 'US', oldPrice: 'USD 12', newPrice: 'USD 13.2' },
        { regionCode: 'AR', oldPrice: 'ARS 9999', newPrice: 'USD 11' },
      ],
      currencyChanges: [{ regionCode: 'AR', billedIn: 'USD', storedPrice: 'ARS 9999', priced: true }],
    });
    expect(result.skippedRegions).toBeUndefined();
    expect(result.warnings).toEqual([
      {
        regionCode: 'AR',
        code: 'CURRENCY_CONVERTED',
        message: 'AR: billing now in USD (was ARS 9999): converted to USD 9.999 at 0.001 USD per ARS (exchange rates of 2025-12-14), then the percentage applied: USD 11',
        rate: 0.001,
        source: 'live',
        from: 'ARS',
        to: 'USD',
      },
    ]);
    expect(preview.exchangeRates).toEqual({ timestamp: RATES_TIMESTAMP, date: '2025-12-14', used: { 'AR:USD': `1000/1|ARS:live@${RATES_TIMESTAMP}|USD` } });
    expect(fetchLiveRegions).toHaveBeenCalledTimes(1);
    expect(getExchangeRates).toHaveBeenCalledTimes(1);

    const write = await (
      await POST(bulkRequest({ ...request, expectedPrices: { coins_100: { US: 'USD 12', AR: 'ARS 9999' } }, exchangeRatesUsed: preview.exchangeRates.used }))
    ).json();
    expect(write.results[0]).toMatchObject({ success: true, committed: true, warnings: [expect.objectContaining({ regionCode: 'AR', code: 'CURRENCY_CONVERTED' })] });
    const [, , , prices, , , options] = updateInAppProductPrices.mock.calls[0];
    expect(prices.AR).toEqual({ currencyCode: 'USD', units: '11' });
    expect(options.expected.AR).toEqual({ currencyCode: 'ARS', units: '9999' });
    expect(options.liveRegions).toEqual(live);
  });

  it('refuses a write whose conversion of AR uses another rate than the preview\'s (RATES_CHANGED), writing nothing', async () => {
    getInAppProduct.mockResolvedValue(arProduct);
    updateInAppProductPrices.mockResolvedValue({});
    const request = { items: [{ type: 'product', id: 'coins_100' }], operation: { type: 'percentage', value: 10 }, targetRegions: ['US', 'AR'] };
    const expectedPrices = { coins_100: { US: 'USD 12', AR: 'ARS 9999' } };
    // Preview at 1000 ARS per USD
    const used = (await (await POST(bulkRequest({ ...request, dryRun: true }))).json()).exchangeRates.used;

    // The rates moved before Apply (a new day's table), or the live rates failed and the fallback ones would be used
    getExchangeRates.mockResolvedValue({ ...rates, rates: { ...rates.rates, ARS: 1100 } });
    let body = await (await POST(bulkRequest({ ...request, expectedPrices, exchangeRatesUsed: used }))).json();
    expect(body.results[0]).toMatchObject({ success: false, committed: false, error: expect.stringMatching(/^RATES_CHANGED: .*preview again/) });
    getExchangeRates.mockRejectedValue(new Error('upstream down'));
    vi.spyOn(console, 'error').mockImplementation(() => {});
    body = await (await POST(bulkRequest({ ...request, expectedPrices, exchangeRatesUsed: used }))).json();
    expect(body.results[0]).toMatchObject({ success: false, committed: false, error: expect.stringMatching(/^RATES_CHANGED/) });
    // Not sent back at all
    body = await (await POST(bulkRequest({ ...request, expectedPrices }))).json();
    expect(body.results[0]).toMatchObject({ success: false, error: expect.stringMatching(/^RATES_CHANGED/) });
    expect(updateInAppProductPrices).not.toHaveBeenCalled();
  });

  it('without the live rates converts AR with the fallback rates, named in the warning', async () => {
    getExchangeRates.mockRejectedValue(new Error('no key'));
    vi.spyOn(console, 'error').mockImplementation(() => {});
    getInAppProduct.mockResolvedValue(arProduct);
    const body = await (
      await POST(bulkRequest({ items: [{ type: 'product', id: 'coins_100' }], operation: { type: 'percentage', value: 10 }, targetRegions: ['AR'], dryRun: true }))
    ).json();
    const [result] = body.results;
    // ARS 9999 at the fallback 1456.11... ARS per USD = USD 6.8669...; +10% = USD 7.55
    expect(result).toMatchObject({ success: true, changes: [{ regionCode: 'AR', oldPrice: 'ARS 9999', newPrice: 'USD 7.55' }] });
    expect(result.warnings[0]).toMatchObject({ code: 'CURRENCY_CONVERTED', source: 'fallback' });
    expect(result.warnings[0].message).toContain("no live exchange rate for ARS; PricingKit's built-in fallback rate");
  });

  it('converts AR with Google Play\'s own conversion when the new currency has no live or fallback rate', async () => {
    fetchLiveRegions.mockResolvedValue({ ...live, currencies: { ...live.currencies, AR: 'XYZ' }, usdRates: { AR: { currency: 'XYZ', unitsPerUsd: 2 } } });
    getInAppProduct.mockResolvedValue(arProduct);
    const body = await (
      await POST(bulkRequest({ items: [{ type: 'product', id: 'coins_100' }], operation: { type: 'percentage', value: 10 }, targetRegions: ['AR'], dryRun: true }))
    ).json();
    // ARS 9999 / 1000 x 2 = XYZ 19.998; +10% = XYZ 22
    expect(body.results[0]).toMatchObject({ success: true, changes: [{ regionCode: 'AR', oldPrice: 'ARS 9999', newPrice: 'XYZ 22' }] });
    expect(body.results[0].warnings[0]).toMatchObject({ code: 'CURRENCY_CONVERTED', source: 'store', from: 'ARS', to: 'XYZ' });
    expect(body.results[0].warnings[0].message).toContain("no live exchange rate for XYZ; Google Play's own price conversion");
  });

  it('refuses the item, never skipping AR or using a rate of 1, only when no source has a rate (MISSING_EXCHANGE_RATE)', async () => {
    fetchLiveRegions.mockResolvedValue({ ...live, currencies: { ...live.currencies, AR: 'XYZ' } });
    getInAppProduct.mockResolvedValue(arProduct);
    updateInAppProductPrices.mockResolvedValue({});
    const request = { items: [{ type: 'product', id: 'coins_100' }], operation: { type: 'percentage', value: 10 }, targetRegions: ['US', 'AR'] };
    const preview = await (await POST(bulkRequest({ ...request, dryRun: true }))).json();
    expect(preview.results[0]).toMatchObject({ success: false, committed: false, error: expect.stringMatching(/^MISSING_EXCHANGE_RATE: no exchange rate to convert ARS for AR \(XYZ\).*Nothing was written/) });
    expect(preview.results[0].skippedRegions).toBeUndefined();

    const write = await (await POST(bulkRequest({ ...request, expectedPrices: { coins_100: { US: 'USD 12', AR: 'ARS 9999' } } }))).json();
    expect(write.results[0]).toMatchObject({ success: false, committed: false });
    expect(updateInAppProductPrices).not.toHaveBeenCalled();
  });

  it('refuses an item even when AR is not a target region (Play refuses sending it back)', async () => {
    getInAppProduct.mockResolvedValue(arProduct);
    const body = await (
      await POST(bulkRequest({ items: [{ type: 'product', id: 'coins_100' }], operation: { type: 'percentage', value: 10 }, targetRegions: ['US'], dryRun: true }))
    ).json();
    expect(body.results[0].success).toBe(false);
    expect(body.results[0].currencyChanges).toEqual([{ regionCode: 'AR', billedIn: 'USD', storedPrice: 'ARS 9999', priced: false }]);
    // No target region needed converting: no exchange rates read
    expect(getExchangeRates).not.toHaveBeenCalled();
  });

  it('prices AR with a fixed price in the live currency, and writes it with the live regions passed on', async () => {
    getInAppProduct.mockResolvedValue(arProduct);
    updateInAppProductPrices.mockResolvedValue({});
    const request = { items: [{ type: 'product', id: 'coins_100' }], operation: { type: 'fixed', value: 4.99, currency: 'USD' }, targetRegions: ['US', 'AR'] };

    const preview = await (await POST(bulkRequest({ ...request, dryRun: true }))).json();
    expect(preview.results[0]).toMatchObject({
      success: true,
      changes: [
        { regionCode: 'US', oldPrice: 'USD 12', newPrice: 'USD 4.99' },
        { regionCode: 'AR', oldPrice: 'ARS 9999', newPrice: 'USD 4.99' },
      ],
      currencyChanges: [{ regionCode: 'AR', billedIn: 'USD', storedPrice: 'ARS 9999', priced: true }],
    });

    const write = await (await POST(bulkRequest({ ...request, expectedPrices: { coins_100: { US: 'USD 12', AR: 'ARS 9999' } } }))).json();
    expect(write.results[0]).toMatchObject({ success: true, committed: true });
    const [, , , prices, , , options] = updateInAppProductPrices.mock.calls[0];
    expect(prices.AR).toEqual({ currencyCode: 'USD', units: '4', nanos: 990000000 });
    expect(options.expected.AR).toEqual({ currencyCode: 'ARS', units: '9999' });
    expect(options.liveRegions).toEqual(live);
  });

  it('a fixed price in the old currency is converted into the currency Play bills AR in now', async () => {
    getInAppProduct.mockResolvedValue(arProduct);
    const body = await (
      await POST(bulkRequest({ items: [{ type: 'product', id: 'coins_100' }], operation: { type: 'fixed', value: 5000, currency: 'ARS' }, targetRegions: ['AR'], dryRun: true }))
    ).json();
    // ARS 5000 / 1000 = USD 5 -> nearest price ending: USD 4.99
    expect(body.results[0]).toMatchObject({
      success: true,
      changes: [{ regionCode: 'AR', oldPrice: 'ARS 9999', newPrice: 'USD 4.99' }],
      warnings: [{ regionCode: 'AR', code: 'CONVERTED_FIXED_PRICE', from: 'ARS', to: 'USD', rate: 0.001 }],
      currencyChanges: [{ regionCode: 'AR', billedIn: 'USD', storedPrice: 'ARS 9999', priced: true }],
    });
    expect(body.results[0].skippedRegions).toBeUndefined();
  });

  it('converts a base plan the same way (rounding)', async () => {
    getSubscription.mockResolvedValue({
      productId: 'premium',
      basePlans: [
        {
          basePlanId: 'monthly',
          regionalConfigs: [
            { regionCode: 'US', price: { currencyCode: 'USD', units: '10' } },
            { regionCode: 'AR', price: { currencyCode: 'ARS', units: '9999' } },
          ],
        },
      ],
    });
    const body = await (
      await POST(bulkRequest({ items: [{ type: 'subscription', id: 'premium' }], operation: { type: 'round', roundTo: 0.99 }, targetRegions: ['US', 'AR'], dryRun: true }))
    ).json();
    // ARS 9999 = USD 9.999, rounded down to a .99 ending: USD 9.99
    expect(body.results[0]).toMatchObject({
      basePlanId: 'monthly',
      success: true,
      changes: [
        { regionCode: 'US', oldPrice: 'USD 10', newPrice: 'USD 9.99' },
        { regionCode: 'AR', oldPrice: 'ARS 9999', newPrice: 'USD 9.99' },
      ],
      currencyChanges: [{ regionCode: 'AR', billedIn: 'USD', priced: true }],
      warnings: [expect.objectContaining({ regionCode: 'AR', code: 'CURRENCY_CONVERTED', message: expect.stringContaining('then the rounding applied') })],
    });
    expect(updateBasePlanPrices).not.toHaveBeenCalled();
  });

  it('still previews when the live currency read fails (the write helpers check again)', async () => {
    fetchLiveRegions.mockRejectedValue(new Error('boom'));
    vi.spyOn(console, 'error').mockImplementation(() => {});
    getInAppProduct.mockResolvedValue(arProduct);
    const body = await (
      await POST(bulkRequest({ items: [{ type: 'product', id: 'coins_100' }], operation: { type: 'percentage', value: 10 }, targetRegions: ['US'], dryRun: true }))
    ).json();
    expect(body.results[0]).toMatchObject({ success: true });
    expect(body.results[0].currencyChanges).toBeUndefined();
  });
});

// PRI-109: Google refusing the token mid-run is a 401 STORE_REFUSED_TOKEN (the
// browser's Connect prompt), with what was already written in the body
describe('POST /api/bulk: Google refuses the access token', () => {
  const refused = () =>
    new GooglePlayApiError({ code: 401, message: 'Request had invalid authentication credentials (raw Google text)', googleStatus: 'UNAUTHENTICATED' });
  const twoProducts = {
    items: [
      { type: 'product', id: 'coins_100' },
      { type: 'product', id: 'coins_200' },
      { type: 'product', id: 'coins_300' },
    ],
    operation: { type: 'percentage', value: 10 },
    targetRegions: ['US'],
    expectedPrices: { coins_100: { US: 'USD 12' }, coins_200: { US: 'USD 12' }, coins_300: { US: 'USD 12' } },
  };

  it('stops at the first 401 and answers 401 STORE_REFUSED_TOKEN with the per-item results', async () => {
    getInAppProduct.mockResolvedValue(product);
    updateInAppProductPrices.mockResolvedValueOnce({}).mockRejectedValueOnce(refused());

    const response = await POST(bulkRequest(twoProducts));
    const body = await response.json();

    expect(response.status).toBe(401);
    expect(response.headers.get('Date')).toBeTruthy();
    expect(response.headers.get('X-PK-Auth-Stage')).toBeNull();
    expect(body).toMatchObject({ code: 'STORE_REFUSED_TOKEN', error: GOOGLE_REFUSED_TOKEN_MESSAGE, success: false, committed: 1, stoppedEarly: true });
    expect(body.stage).toBeUndefined();
    expect(body.results).toHaveLength(3);
    expect(body.results[0]).toMatchObject({ id: 'coins_100', success: true, committed: true });
    expect(body.results[1]).toMatchObject({ id: 'coins_200', success: false, committed: false, error: GOOGLE_REFUSED_TOKEN_MESSAGE });
    expect(body.results[2]).toMatchObject({ id: 'coins_300', success: false, committed: false, error: expect.stringMatching(/^Skipped: Google Play refused/) });
    // The third item is never read or written; Google's own text is never passed on
    expect(getInAppProduct).toHaveBeenCalledTimes(2);
    expect(updateInAppProductPrices).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(body)).not.toContain('raw Google text');
  });

  it('stops even without stopOnFailure when a read is refused, and skips the remaining base plans', async () => {
    getSubscription.mockResolvedValue({
      productId: 'premium',
      basePlans: [
        { basePlanId: 'monthly', regionalConfigs: [{ regionCode: 'US', price: { currencyCode: 'USD', units: '10' } }] },
        { basePlanId: 'yearly', regionalConfigs: [{ regionCode: 'US', price: { currencyCode: 'USD', units: '100' } }] },
      ],
    });
    updateBasePlanPrices.mockRejectedValueOnce(refused());
    getInAppProduct.mockRejectedValue(refused());

    const response = await POST(
      bulkRequest({
        items: [
          { type: 'subscription', id: 'premium' },
          { type: 'product', id: 'coins_100' },
        ],
        operation: { type: 'percentage', value: 10 },
        targetRegions: ['US'],
        expectedPrices: { 'premium/monthly': { US: 'USD 10' }, 'premium/yearly': { US: 'USD 100' }, coins_100: { US: 'USD 12' } },
      })
    );
    const body = await response.json();

    expect(response.status).toBe(401);
    expect(body).toMatchObject({ code: 'STORE_REFUSED_TOKEN', committed: 0 });
    expect(body.results.map((r: { id: string; basePlanId?: string; error?: string }) => [r.basePlanId ?? r.id, r.error])).toEqual([
      ['monthly', GOOGLE_REFUSED_TOKEN_MESSAGE],
      ['yearly', expect.stringMatching(/^Skipped: Google Play refused/)],
      ['coins_100', expect.stringMatching(/^Skipped: Google Play refused/)],
    ]);
    expect(updateBasePlanPrices).toHaveBeenCalledTimes(1);
    expect(getInAppProduct).not.toHaveBeenCalled();
  });

  it('answers a dry run refused on its first read the same way, with nothing written', async () => {
    getInAppProduct.mockRejectedValue(refused());
    const response = await POST(bulkRequest({ ...twoProducts, expectedPrices: undefined, dryRun: true }));
    const body = await response.json();

    expect(response.status).toBe(401);
    expect(body).toMatchObject({ code: 'STORE_REFUSED_TOKEN', dryRun: true, committed: 0 });
    expect(getInAppProduct).toHaveBeenCalledTimes(1);
  });

  it('answers 401 with no results when the live currency read is refused, before any item', async () => {
    fetchLiveRegions.mockRejectedValue(refused());
    const response = await POST(bulkRequest(twoProducts));
    const body = await response.json();

    expect(response.status).toBe(401);
    expect(body).toMatchObject({ code: 'STORE_REFUSED_TOKEN', error: GOOGLE_REFUSED_TOKEN_MESSAGE });
    expect(body.results).toBeUndefined();
    expect(getInAppProduct).not.toHaveBeenCalled();
  });

  it('keeps other store errors per item in a 200 answer', async () => {
    getInAppProduct.mockResolvedValue(product);
    updateInAppProductPrices.mockRejectedValueOnce(new GooglePlayApiError({ code: 403, message: 'forbidden' })).mockResolvedValue({});
    const response = await POST(bulkRequest(twoProducts));
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body).toMatchObject({ successful: 2, failed: 1 });
    expect(body.code).toBeUndefined();
  });
});

describe("POST /api/bulk: Google Play's published price ranges", () => {
  const ranged: InAppProduct = {
    ...product,
    prices: {
      US: { currencyCode: 'USD', units: '0', nanos: 100_000_000 },
      GB: { currencyCode: 'GBP', units: '2100' },
      AR: { currencyCode: 'USD', units: '2' },
      AF: { currencyCode: 'USD', units: '0', nanos: 10_000_000 },
    },
  };
  const request = {
    items: [{ type: 'product', id: 'coins_100' }],
    operation: { type: 'percentage', value: -60 },
    targetRegions: ['US', 'GB', 'AR', 'AF'],
  };

  it('preview: raises a price below the minimum (newPrice carries it), keeps one above the maximum, both noted; nothing skipped', async () => {
    getInAppProduct.mockResolvedValue(ranged);
    const body = await (await POST(bulkRequest({ ...request, dryRun: true }))).json();
    const [result] = body.results;

    expect(result.success).toBe(true);
    expect(result.skippedRegions).toBeUndefined();
    // USD 0.10 -60% = USD 0.04, raised to USD 0.05; GBP 2100 -60% = GBP 840, above GBP 810, kept;
    // AR priced in USD (the table lists ARS) and AF (no range) aren't checked
    expect(result.changes).toEqual([
      { regionCode: 'US', oldPrice: 'USD 0.1', newPrice: 'USD 0.05' },
      { regionCode: 'GB', oldPrice: 'GBP 2100', newPrice: 'GBP 840' },
      { regionCode: 'AR', oldPrice: 'USD 2', newPrice: 'USD 0.8' },
      { regionCode: 'AF', oldPrice: 'USD 0.01', newPrice: 'USD 0' },
    ]);
    expect(result.warnings).toEqual([
      { regionCode: 'US', code: 'RAISED_TO_STORE_MINIMUM', message: "US: USD 0.04 is below Google Play's minimum of USD 0.05 there; raised to USD 0.05" },
      { regionCode: 'GB', code: 'ABOVE_STORE_MAXIMUM', message: expect.stringMatching(/^GB: GBP 840 is above Google Play's listed maximum of GBP 810; .*raised limit/) },
    ]);
    expect(updateInAppProductPrices).not.toHaveBeenCalled();
  });

  it('write: sends the raised price', async () => {
    getInAppProduct.mockResolvedValue(ranged);
    updateInAppProductPrices.mockResolvedValue({});
    const body = await (
      await POST(bulkRequest({ ...request, targetRegions: ['US', 'GB'], expectedPrices: { coins_100: { US: 'USD 0.1', GB: 'GBP 2100' } } }))
    ).json();

    expect(body.results[0]).toMatchObject({ success: true, committed: true });
    expect(updateInAppProductPrices.mock.calls[0][3]).toEqual({
      US: { currencyCode: 'USD', units: '0', nanos: 50_000_000 },
      GB: { currencyCode: 'GBP', units: '840', nanos: undefined },
    });
    expect(body.skippedRegions).toBe(0);
  });
});
