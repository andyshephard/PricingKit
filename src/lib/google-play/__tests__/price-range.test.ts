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
    expect(text).toMatch(/PricingKit doesn't check Play's price ranges before sending/);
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
    serve(subscription, refusal('Price for region ID is below the minimum allowed price.'));
    const edit = updateBasePlanPrices(tokens, PKG, 'premium', 'monthly', [{ regionCode: 'ID', price: { currencyCode: 'IDR', units: '100' } }], {}, {
      liveRegions: { version: LIVE.regionsVersion, currencies: LIVE.currencies },
    });
    await expect(edit).rejects.toMatchObject({ status: 422, code: PRICE_OUT_OF_RANGE, details: { regions: [{ region: 'ID' }] } });
  });

  it('one-time product price edit: PRICE_OUT_OF_RANGE naming the region', async () => {
    serve(product, refusal('Price for region ID is below the minimum allowed price.'));
    const edit = updateInAppProductPrices(tokens, PKG, 'coins', { ID: { currencyCode: 'IDR', units: '100' } }, undefined, {}, {
      liveRegions: { version: LIVE.regionsVersion, currencies: LIVE.currencies },
    });
    await expect(edit).rejects.toMatchObject({ status: 422, code: PRICE_OUT_OF_RANGE });
  });
});
