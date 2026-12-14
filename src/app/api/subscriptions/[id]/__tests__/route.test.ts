import { describe, it, expect, vi, beforeEach } from 'vitest';
import { NextRequest } from 'next/server';
import { googleHeaders } from '@/app/api/__tests__/helpers';

// The real store helpers run; only the Google Play HTTP client is faked.
const googlePlayFetch = vi.fn();
vi.mock('@/lib/google-play/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/google-play/client')>()),
  googlePlayFetch: (...args: unknown[]) => googlePlayFetch(...args),
}));

import { GooglePlayApiError } from '@/lib/google-play/client';
import { PATCH, DELETE } from '../route';

const subscription = {
  packageName: 'com.example.app',
  productId: 'premium',
  basePlans: [
    {
      basePlanId: 'monthly',
      regionalConfigs: [
        { regionCode: 'US', price: { currencyCode: 'USD', units: '9', nanos: 990000000 }, newSubscriberAvailability: true },
        { regionCode: 'GB', price: { currencyCode: 'GBP', units: '8', nanos: 990000000 }, newSubscriberAvailability: true },
      ],
    },
  ],
};

let regionVersion: { version: string } | undefined;
let subscriptionExists: boolean;
/** Each region's billing currency, as Play's price conversion reports it */
let liveCurrencies: Record<string, string>;

function fakeGoogle(_tokens: unknown, path: string, options: { method?: string } = {}) {
  const method = options.method ?? 'GET';
  if (path.endsWith(':convertRegionPrices')) {
    const convertedRegionPrices = Object.fromEntries(
      Object.entries(liveCurrencies).map(([regionCode, currencyCode]) => [regionCode, { regionCode, price: { currencyCode, units: '1' } }])
    );
    return Promise.resolve({ convertedRegionPrices, ...(regionVersion ? { regionVersion } : {}) });
  }
  if (method === 'GET') {
    if (!subscriptionExists) return Promise.reject(new GooglePlayApiError({ code: 404, message: 'Requested entity was not found.' }));
    return Promise.resolve(structuredClone(subscription));
  }
  if (method === 'PATCH') return Promise.resolve(structuredClone(subscription));
  return Promise.reject(new Error(`unexpected ${method} ${path}`));
}

function request(method: 'PATCH' | 'DELETE', body: unknown) {
  return new NextRequest('http://localhost/api/subscriptions/premium', {
    method,
    headers: { ...googleHeaders(), 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

const params = { params: Promise.resolve({ id: 'premium' }) };
const usPrice = [{ regionCode: 'US', price: { currencyCode: 'USD', units: '10', nanos: 990000000 } }];

function patches() {
  return googlePlayFetch.mock.calls.filter(([, , options]) => (options as { method?: string } | undefined)?.method === 'PATCH');
}

beforeEach(() => {
  googlePlayFetch.mockReset();
  googlePlayFetch.mockImplementation(fakeGoogle);
  regionVersion = { version: '2022/02' };
  subscriptionExists = true;
  liveCurrencies = { US: 'USD', GB: 'GBP' };
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

describe('PATCH /api/subscriptions/[id]', () => {
  it('updates a base plan', async () => {
    const response = await PATCH(request('PATCH', { basePlanId: 'monthly', regionalConfigs: usPrice }), params);
    expect(response.status).toBe(200);
    expect(patches()).toHaveLength(1);
  });

  it('answers 404 for an unknown base plan, without patching', async () => {
    const response = await PATCH(request('PATCH', { basePlanId: 'does-not-exist', regionalConfigs: usPrice }), params);
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: 'Subscription or base plan not found' });
    expect(patches()).toHaveLength(0);
  });

  it('answers 404 for an unknown subscription', async () => {
    subscriptionExists = false;
    const response = await PATCH(request('PATCH', { basePlanId: 'monthly', regionalConfigs: usPrice }), params);
    expect(response.status).toBe(404);
    expect(patches()).toHaveLength(0);
  });

  it('refuses the edit with 422 NO_REGIONS_VERSION when Play reports no regions version', async () => {
    regionVersion = undefined;
    const response = await PATCH(request('PATCH', { basePlanId: 'monthly', regionalConfigs: usPrice }), params);
    expect(response.status).toBe(422);
    const body = await response.json();
    expect(body.code).toBe('NO_REGIONS_VERSION');
    expect(body.error).toMatch(/^Google Play reported no regions version/);
    expect(patches()).toHaveLength(0);
  });

  it('refuses a region whose billing currency changed with 409 REGION_CURRENCY_CHANGED and the regions', async () => {
    liveCurrencies = { US: 'USD', GB: 'EUR' };
    const response = await PATCH(request('PATCH', { basePlanId: 'monthly', regionalConfigs: usPrice }), params);
    expect(response.status).toBe(409);
    const body = await response.json();
    expect(body.code).toBe('REGION_CURRENCY_CHANGED');
    expect(Array.isArray(body.regions)).toBe(true);
    expect(JSON.stringify(body.regions)).toContain('GB');
    expect(patches()).toHaveLength(0);
  });

  it("passes Google's 400 refusal through", async () => {
    googlePlayFetch.mockImplementation((tokens: unknown, path: string, options: { method?: string } = {}) =>
      options.method === 'PATCH'
        ? Promise.reject(new GooglePlayApiError({ code: 400, message: 'Region US needs a price.' }))
        : fakeGoogle(tokens, path, options));
    const response = await PATCH(request('PATCH', { basePlanId: 'monthly', regionalConfigs: usPrice }), params);
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: 'Region US needs a price.' });
  });

  it("answers Google's out-of-range price refusal with 422 PRICE_OUT_OF_RANGE naming the region", async () => {
    // Example wording: Google documents neither its limits nor this message
    googlePlayFetch.mockImplementation((tokens: unknown, path: string, options: { method?: string } = {}) =>
      options.method === 'PATCH'
        ? Promise.reject(new GooglePlayApiError({ code: 400, message: 'Price for region US is below the minimum allowed price.' }))
        : fakeGoogle(tokens, path, options));
    const response = await PATCH(request('PATCH', { basePlanId: 'monthly', regionalConfigs: usPrice }), params);
    expect(response.status).toBe(422);
    const body = await response.json();
    expect(body.code).toBe('PRICE_OUT_OF_RANGE');
    expect(body.regions).toEqual([{ region: 'US' }]);
    expect(body.error).toContain('Google said: "Price for region US is below the minimum allowed price."');
  });

  it("raises a price below Google Play's published minimum to it and says so in `warnings`", async () => {
    const tooLow = [{ regionCode: 'US', price: { currencyCode: 'USD', units: '0', nanos: 40_000_000 } }];
    const response = await PATCH(request('PATCH', { basePlanId: 'monthly', regionalConfigs: tooLow }), params);
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.warnings).toEqual([
      { regionCode: 'US', code: 'RAISED_TO_STORE_MINIMUM', message: "US: USD 0.04 is below Google Play's minimum of USD 0.05 there; raised to USD 0.05" },
    ]);
    expect(JSON.stringify((patches()[0][2] as { body: unknown }).body)).toContain('"price":{"currencyCode":"USD","units":"0","nanos":50000000}');
  });

  it('answers without `warnings` when every price is within range', async () => {
    const response = await PATCH(request('PATCH', { basePlanId: 'monthly', regionalConfigs: usPrice }), params);
    expect(response.status).toBe(200);
    expect((await response.json()).warnings).toBeUndefined();
  });

  it('keeps unexpected failures generic', async () => {
    googlePlayFetch.mockRejectedValue(new Error('upstream detail that stays in the log'));
    const response = await PATCH(request('PATCH', { basePlanId: 'monthly', regionalConfigs: usPrice }), params);
    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ error: 'Failed to update subscription' });
  });
});

describe('DELETE /api/subscriptions/[id]', () => {
  it('answers 404 for an unknown base plan, without patching', async () => {
    const response = await DELETE(request('DELETE', { basePlanId: 'does-not-exist', regionCode: 'GB' }), params);
    expect(response.status).toBe(404);
    expect(patches()).toHaveLength(0);
  });

  it('answers 404 for an unknown subscription', async () => {
    subscriptionExists = false;
    const response = await DELETE(request('DELETE', { basePlanId: 'monthly', regionCode: 'GB' }), params);
    expect(response.status).toBe(404);
  });

  it('answers 404 for a region the base plan does not have', async () => {
    const response = await DELETE(request('DELETE', { basePlanId: 'monthly', regionCode: 'FR' }), params);
    expect(response.status).toBe(404);
    expect(patches()).toHaveLength(0);
  });

  it('refuses the delete with 422 NO_REGIONS_VERSION when Play reports no regions version', async () => {
    regionVersion = undefined;
    const response = await DELETE(request('DELETE', { basePlanId: 'monthly', regionCode: 'GB' }), params);
    expect(response.status).toBe(422);
    expect((await response.json()).code).toBe('NO_REGIONS_VERSION');
    expect(patches()).toHaveLength(0);
  });

  it('deletes one region', async () => {
    const response = await DELETE(request('DELETE', { basePlanId: 'monthly', regionCode: 'GB' }), params);
    expect(response.status).toBe(200);
    expect(patches()).toHaveLength(1);
  });
});
