import { describe, it, expect, vi, beforeEach } from 'vitest';
import { HeaderTokenSource } from '../../token-source';

vi.mock('../client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../client')>();
  return { ...actual, googlePlayFetch: vi.fn() };
});

import { googlePlayFetch, GooglePlayApiError } from '../client';
import { updateBasePlanPrices } from '../subscriptions';
import { updateInAppProductPrices } from '../products';
import { explainPlayPriceRefusal, explainPriceOutOfRange, PRICE_OUT_OF_RANGE, PLAY_PRICE_RANGES_URL } from '../price-range';
import { REGION_CURRENCY_CHANGED } from '../region-currencies';
import { ApiError } from '../../utils/api-error';

const fetchMock = vi.mocked(googlePlayFetch);
const tokens = new HeaderTokenSource('google', 'test-access-token', 'test@example.iam.gserviceaccount.com');
const PKG = 'com.example.app';
const LIVE = { regionsVersion: '2025/03', currencies: { US: 'USD', ID: 'IDR' } };

// Google documents neither per-region limits in the API nor the wording of its
// refusal: these messages are examples of the shapes the matcher accepts.
const refusal = (message: string, code = 400) =>
  new GooglePlayApiError({ code, message, googleStatus: 'INVALID_ARGUMENT', errors: [{ reason: 'badRequest', message }] });

type Options = { method?: string; body?: unknown };

function serve(resource: unknown, error: unknown) {
  const snapshot = JSON.stringify(resource);
  fetchMock.mockImplementation(async (_c, _path, options) => {
    if ((options as Options | undefined)?.method === 'PATCH') throw error;
    return JSON.parse(snapshot);
  });
}

const subscription = {
  packageName: PKG,
  productId: 'premium',
  basePlans: [{ basePlanId: 'monthly', regionalConfigs: [{ regionCode: 'ID', newSubscriberAvailability: true, price: { currencyCode: 'IDR', units: '15000' } }] }],
};

const product = {
  packageName: PKG,
  productId: 'coins',
  purchaseOptions: [{ purchaseOptionId: 'default', regionalPricingAndAvailabilityConfigs: [{ regionCode: 'ID', availability: 'AVAILABLE', price: { currencyCode: 'IDR', units: '15000' } }] }],
};

beforeEach(() => {
  fetchMock.mockReset();
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

describe('explainPriceOutOfRange', () => {
  it.each([
    'Price for region ID is below the minimum allowed price.',
    'The price in region code ID is too low.',
    'Price IDR 100 for region ID is out of range: minimum is IDR 1000.',
    'regionCode ID: price must be less than or equal to the maximum price.',
  ])('names the region and keeps Google\'s words: %s', (message) => {
    const explained = explainPriceOutOfRange(refusal(message));
    expect(explained).toBeInstanceOf(ApiError);
    expect(explained).toMatchObject({ status: 422, code: PRICE_OUT_OF_RANGE, platform: 'google', retryable: false, details: { regions: [{ region: 'ID' }] } });
    const text = (explained as ApiError).message;
    expect(text).toMatch(/^PRICE_OUT_OF_RANGE: Google Play refused the price for ID as outside the range it accepts there\./);
    expect(text).toContain(`Google said: "${message}"`);
    expect(text).toContain(PLAY_PRICE_RANGES_URL);
    expect(text).toMatch(/PricingKit checks prices against Google's published ranges \(the version dated 2026-09-28; /);
  });

  it('still explains a refusal that names no region', () => {
    const explained = explainPriceOutOfRange(refusal('Price exceeds the maximum allowed.')) as ApiError;
    expect(explained.code).toBe(PRICE_OUT_OF_RANGE);
    expect(explained.message).toMatch(/refused a price as outside the range it accepts in one of the regions sent\./);
    expect(explained.details).toEqual({ regions: [] });
  });

  it.each([
    ['not about a price range', refusal('Price for region XX is required.')],
    ['a price range wording on another status', refusal('Price for region ID is below the minimum allowed price.', 409)],
    ['a range wording that is not about a price', refusal('Request size exceeds the maximum.')],
    // A comparison alone is not a range: these are about other prices or rules
    ['a comparison with another price', refusal('Offer phase price must be less than the base plan price.')],
    ['a comparison with zero', refusal('Price must be greater than zero.')],
    ['a comparison with the base price', refusal('The price for region ID is above the base plan price.')],
    ['an exceeds comparison', refusal('Offer price exceeds the prorated base plan price.')],
    ['a plain Error', new Error('Price for region ID is below the minimum allowed price.')],
    ['an Apple error', new ApiError('Price for region ID is below the minimum allowed price.', { status: 400, platform: 'apple' })],
  ])('leaves other errors alone: %s', (_label, error) => {
    expect(explainPriceOutOfRange(error)).toBe(error);
  });

  it("caps Google's quoted message", () => {
    const long = `Price for region ID is below the minimum allowed price. ${'x'.repeat(1000)}`;
    const text = (explainPriceOutOfRange(refusal(long)) as ApiError).message;
    expect(text.length).toBeLessThan(800);
    expect(text).toContain('...');
  });

  it('keeps the original as the cause', () => {
    const original = refusal('Price for region ID is below the minimum allowed price.');
    expect((explainPriceOutOfRange(original) as ApiError).cause).toBe(original);
  });
});

describe('explainPlayPriceRefusal', () => {
  it('explains a currency refusal first, as before', () => {
    const explained = explainPlayPriceRefusal(refusal('Invalid currency for region code AR at the specified regions version 2025/03. Expected USD but got ARS.'));
    expect(explained).toMatchObject({ code: REGION_CURRENCY_CHANGED });
  });
});

describe("Google's out-of-range refusal on a write", () => {
  it('base plan price edit: PRICE_OUT_OF_RANGE naming the region', async () => {
    // Above Google's listed maximum (IDR 16230000) is sent (the account may have the raised limit), so Google's refusal is the backstop
    serve(subscription, refusal('Price for region ID is above the maximum allowed price.'));
    const edit = updateBasePlanPrices(tokens, PKG, 'premium', 'monthly', [{ regionCode: 'ID', price: { currencyCode: 'IDR', units: '20000000' } }], {}, {
      liveRegions: { version: LIVE.regionsVersion, currencies: LIVE.currencies },
    });
    await expect(edit).rejects.toMatchObject({ status: 422, code: PRICE_OUT_OF_RANGE, details: { regions: [{ region: 'ID' }] } });
  });

  it('one-time product price edit: PRICE_OUT_OF_RANGE naming the region', async () => {
    serve(product, refusal('Price for region ID is above the maximum allowed price.'));
    const edit = updateInAppProductPrices(tokens, PKG, 'coins', { ID: { currencyCode: 'IDR', units: '20000000' } }, undefined, {}, {
      liveRegions: { version: LIVE.regionsVersion, currencies: LIVE.currencies },
    });
    await expect(edit).rejects.toMatchObject({ status: 422, code: PRICE_OUT_OF_RANGE });
  });
});

describe("Google's published minimum, before sending (edit routes: priceRangeWarnings)", () => {
  const live = { version: LIVE.regionsVersion, currencies: LIVE.currencies };
  const patchBody = () => {
    const call = fetchMock.mock.calls.find(([, , options]) => (options as Options | undefined)?.method === 'PATCH');
    return (call?.[2] as Options | undefined)?.body as Record<string, unknown> | undefined;
  };
  const serveOk = (resource: unknown) => {
    const snapshot = JSON.stringify(resource);
    fetchMock.mockImplementation(async () => JSON.parse(snapshot));
  };

  it('base plan price edit below the minimum: sent at the minimum, with the warning', async () => {
    serveOk(subscription);
    const warnings: unknown[] = [];
    await updateBasePlanPrices(tokens, PKG, 'premium', 'monthly', [{ regionCode: 'ID', price: { currencyCode: 'IDR', units: '999' } }], {}, {
      liveRegions: live,
      priceRangeWarnings: warnings as never,
    });
    expect(JSON.stringify(patchBody())).toContain('"regionCode":"ID","newSubscriberAvailability":true,"price":{"currencyCode":"IDR","units":"1000"}');
    expect(warnings).toEqual([{ regionCode: 'ID', code: 'RAISED_TO_STORE_MINIMUM', message: "ID: IDR 999 is below Google Play's minimum of IDR 1000 there; raised to IDR 1000" }]);
  });

  it('one-time product price edit below the minimum: sent at the minimum; above the maximum: sent unchanged, both noted', async () => {
    const twoRegions = {
      ...product,
      purchaseOptions: [{ ...product.purchaseOptions[0], regionalPricingAndAvailabilityConfigs: [...product.purchaseOptions[0].regionalPricingAndAvailabilityConfigs, { regionCode: 'US', availability: 'AVAILABLE', price: { currencyCode: 'USD', units: '1' } }] }],
    };
    serveOk(twoRegions);
    const warnings: Array<{ regionCode: string; code: string }> = [];
    await updateInAppProductPrices(tokens, PKG, 'coins', { US: { currencyCode: 'USD', units: '0', nanos: 40_000_000 }, ID: { currencyCode: 'IDR', units: '20000000' } }, undefined, {}, {
      liveRegions: live,
      priceRangeWarnings: warnings as never,
    });
    const body = JSON.stringify(patchBody());
    expect(body).toContain('"regionCode":"US","availability":"AVAILABLE","price":{"currencyCode":"USD","units":"0","nanos":50000000}');
    expect(body).toContain('"price":{"currencyCode":"IDR","units":"20000000"}');
    expect(warnings.map((w) => [w.regionCode, w.code])).toEqual([['US', 'RAISED_TO_STORE_MINIMUM'], ['ID', 'ABOVE_STORE_MAXIMUM']]);
  });

  it('judges only changed regions: a price re-sent as fetched is never raised', async () => {
    const legacy = { ...subscription, basePlans: [{ basePlanId: 'monthly', regionalConfigs: [{ regionCode: 'ID', newSubscriberAvailability: true, price: { currencyCode: 'IDR', units: '500' } }] }] };
    serveOk(legacy);
    const warnings: unknown[] = [];
    await updateBasePlanPrices(tokens, PKG, 'premium', 'monthly', [{ regionCode: 'ID', price: { currencyCode: 'IDR', units: '500' } }], {}, { liveRegions: live, priceRangeWarnings: warnings as never });
    expect(JSON.stringify(patchBody())).toContain('"units":"500"');
    expect(warnings).toEqual([]);
  });

  it('without priceRangeWarnings (plans, bulk: already fitted) the price is sent exactly as given', async () => {
    serveOk(subscription);
    await updateBasePlanPrices(tokens, PKG, 'premium', 'monthly', [{ regionCode: 'ID', price: { currencyCode: 'IDR', units: '999' } }], {}, { liveRegions: live });
    expect(JSON.stringify(patchBody())).toContain('"units":"999"');
  });
});
