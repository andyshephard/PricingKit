import { describe, it, expect, vi, beforeEach } from 'vitest';
import { NextRequest } from 'next/server';
import { ApiError } from '@/lib/utils/api-error';
import { RequestBudget } from '@/lib/utils/request-budget';

import { appleHeaders } from '@/app/api/__tests__/helpers';

const listSubscriptionPricePointsByTerritory = vi.fn();
vi.mock('@/lib/apple-connect/price-points', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/apple-connect/price-points')>()),
  listSubscriptionPricePointsByTerritory: (...args: unknown[]) => listSubscriptionPricePointsByTerritory(...args),
}));

/** A ladder read for one territory: alpha-3 -> points, each in `currency` */
function ladder(alpha3: string, currency: string | undefined, prices: string[]) {
  return new Map([[alpha3, prices.map((customerPrice, i) => ({ id: `${alpha3}-${i}`, territory: alpha3, currency, customerPrice, proceeds: '1' }))]]);
}

const listTerritoryCurrencies = vi.fn();
vi.mock('@/lib/apple-connect/territory-currencies', () => ({
  listTerritoryCurrencies: (...args: unknown[]) => listTerritoryCurrencies(...args),
}));

const assertSubscriptionInApp = vi.fn(async (..._args: unknown[]) => {});
vi.mock('@/lib/apple-connect/ownership', () => ({ assertSubscriptionInApp: (...args: unknown[]) => assertSubscriptionInApp(...args) }));

const getExchangeRates = vi.fn();
vi.mock('@/lib/exchange-rates/client', () => ({ getExchangeRates: (...args: unknown[]) => getExchangeRates(...args) }));
const subscriptionStoreRates = vi.fn();
vi.mock('@/lib/apple-connect/store-rates', () => ({ subscriptionStoreRates: (...args: unknown[]) => subscriptionStoreRates(...args) }));

import { POST } from '../route';

async function events(response: Response) {
  const text = await response.text();
  return text.trim().split('\n').map((line) => JSON.parse(line));
}

function request(territories: Record<string, { targetPrice: number; currency: string }>) {
  return new NextRequest('http://localhost/api/apple/subscriptions/123/price-points/batch', {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...appleHeaders() },
    body: JSON.stringify({ territories }),
  });
}

// Block body: a function returned from beforeEach runs as a teardown in vitest
beforeEach(() => {
  listSubscriptionPricePointsByTerritory.mockReset();
  assertSubscriptionInApp.mockReset();
  assertSubscriptionInApp.mockResolvedValue(undefined);
  getExchangeRates.mockReset();
  subscriptionStoreRates.mockReset();
  subscriptionStoreRates.mockResolvedValue({ store: 'app-store', regions: {} });
  listTerritoryCurrencies.mockReset();
  listTerritoryCurrencies.mockResolvedValue(new Map());
});

describe('POST price-points/batch: the subscription', () => {
  it('must be a numeric ID: anything else never reaches the App Store Connect path', async () => {
    for (const id of ['..', 'v1/apps', '123%2F..%2Fapps', 'abc']) {
      const res = await POST(request({ US: { targetPrice: 5, currency: 'USD' } }), { params: Promise.resolve({ id }) });
      expect(res.status, id).toBe(400);
    }
    expect(assertSubscriptionInApp).not.toHaveBeenCalled();
    expect(listSubscriptionPricePointsByTerritory).not.toHaveBeenCalled();
  });

  it("must belong to the session's app", async () => {
    assertSubscriptionInApp.mockRejectedValue(new ApiError('not in app', { status: 409, code: 'APP_MISMATCH', platform: 'apple' }));
    const res = await POST(request({ US: { targetPrice: 5, currency: 'USD' } }), { params: Promise.resolve({ id: '123' }) });
    expect(res.status).toBe(409);
    expect(listSubscriptionPricePointsByTerritory).not.toHaveBeenCalled();
  });

  it('takes only territory codes as keys', async () => {
    const res = await POST(request({ constructor: { targetPrice: 5, currency: 'USD' } }), { params: Promise.resolve({ id: '123' }) });
    expect(res.status).toBe(400);
  });
});

describe('POST price-points/batch', () => {
  it('passes one RequestBudget to every lookup in the run', async () => {
    listSubscriptionPricePointsByTerritory.mockImplementation(async (_c: unknown, _id: string, [t]: string[]) =>
      ladder(t, t === 'USA' ? 'USD' : 'GBP', ['4.99'])
    );
    const response = await POST(request({ US: { targetPrice: 5, currency: 'USD' }, GB: { targetPrice: 4, currency: 'GBP' } }), {
      params: Promise.resolve({ id: '123' }),
    });
    const done = (await events(response)).at(-1);
    expect(done.type).toBe('done');
    const budgets = listSubscriptionPricePointsByTerritory.mock.calls.map((call) => call[3]?.budget);
    expect(budgets[0]).toBeInstanceOf(RequestBudget);
    expect(budgets[1]).toBe(budgets[0]);
  });

  it('aborts the run when the budget is spent instead of skipping every territory', async () => {
    listSubscriptionPricePointsByTerritory.mockRejectedValue(
      new ApiError('Request budget exceeded', { status: 429, code: 'BUDGET_EXCEEDED', platform: 'apple', retryable: false })
    );
    const response = await POST(request({ US: { targetPrice: 5, currency: 'USD' } }), {
      params: Promise.resolve({ id: '123' }),
    });
    const last = (await events(response)).at(-1);
    expect(last.type).toBe('error');
    expect(listSubscriptionPricePointsByTerritory).toHaveBeenCalledTimes(1);
  });

  it('resolves the closest point in the reviewed currency, with its exact amount and the live currency', async () => {
    listSubscriptionPricePointsByTerritory.mockResolvedValue(ladder('USA', 'USD', ['4.99', '5.99', '6.99']));
    const response = await POST(request({ US: { targetPrice: 5.99, currency: 'USD' } }), { params: Promise.resolve({ id: '123' }) });
    const done = (await events(response)).at(-1);
    expect(listSubscriptionPricePointsByTerritory.mock.calls[0][2]).toEqual(['USA']);
    expect(done.data.resolved.US).toEqual({ pricePointId: 'USA-1', tierPrice: 5.99, customerPrice: '5.99', currency: 'USD' });
  });

  it('reads no exchange rates when every territory is billed in the reviewed currency', async () => {
    listSubscriptionPricePointsByTerritory.mockResolvedValue(ladder('USA', 'USD', ['9.99']));
    const done = (await events(await POST(request({ US: { targetPrice: 9.99, currency: 'USD' } }), { params: Promise.resolve({ id: '123' }) }))).at(-1);
    expect(done.data.resolved.US.pricePointId).toBe('USA-0');
    expect(done.data.warnings).toEqual({});
    expect(getExchangeRates).not.toHaveBeenCalled();
    expect(subscriptionStoreRates).not.toHaveBeenCalled();
  });

  it("converts a territory Apple bills in another currency than the review (BGR in EUR, reviewed in BGN) at the day's rate, snaps it in EUR and warns", async () => {
    getExchangeRates.mockResolvedValue({ base: 'USD', rates: { BGN: 2, EUR: 1 }, timestamp: Date.UTC(2026, 11, 14) / 1000, fetchedAt: '2026-12-14T00:00:00.000Z' });
    listSubscriptionPricePointsByTerritory.mockImplementation(async (_c: unknown, _id: string, [t]: string[]) =>
      t === 'BGR' ? ladder('BGR', 'EUR', ['4.99', '9.99', '19.99']) : ladder(t, 'USD', ['9.99'])
    );
    const response = await POST(
      request({ BG: { targetPrice: 9.99, currency: 'BGN' }, US: { targetPrice: 9.99, currency: 'USD' } }),
      { params: Promise.resolve({ id: '123' }) }
    );
    const done = (await events(response)).at(-1);
    expect(done.type).toBe('done');
    // 9.99 BGN at 2 BGN per EUR is 4.995 EUR: never snapped to the BGN-looking 9.99
    expect(done.data.resolved.BG).toEqual({ pricePointId: 'BGR-0', tierPrice: 4.99, customerPrice: '4.99', currency: 'EUR' });
    expect(done.data.resolved.US.pricePointId).toBe('USA-0');
    expect(done.data.skipped).toEqual([]);
    expect(done.data.warningCodes).toEqual({ BG: 'CURRENCY_CONVERTED' });
    expect(done.data.warnings.BG).toBe(
      "BG is billed in EUR now, not BGN as reviewed: converted BGN 9.99 to EUR 4.995 at 1 EUR = 2 BGN (exchange rates of 2026-12-14), then snapped to Apple's nearest EUR price point"
    );
    expect(getExchangeRates).toHaveBeenCalledTimes(1);
    // Both currencies had a live rate: the App Store's conversion isn't read
    expect(subscriptionStoreRates).not.toHaveBeenCalled();
  });

  it('converts with the built-in rates, and names them, when the live rates are unavailable', async () => {
    getExchangeRates.mockRejectedValue(new Error('no key'));
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    listSubscriptionPricePointsByTerritory.mockResolvedValue(ladder('BGR', 'EUR', ['4.99', '9.99', '19.99']));
    const done = (await events(await POST(request({ BG: { targetPrice: 9.99, currency: 'BGN' } }), { params: Promise.resolve({ id: '123' }) }))).at(-1);
    warnSpy.mockRestore();
    expect(done.data.resolved.BG.currency).toBe('EUR');
    expect(done.data.resolved.BG.pricePointId).toBe('BGR-0');
    expect(done.data.warnings.BG).toMatch(/no live exchange rate for BGN; PricingKit's built-in fallback rate \(\d{4}-\d{2}-\d{2}\); no live exchange rate for EUR; PricingKit's built-in fallback rate/);
  });

  it("converts with the App Store's own conversion when a currency has no live or fallback rate", async () => {
    getExchangeRates.mockResolvedValue({ base: 'USD', rates: { BGN: 2 }, timestamp: Date.UTC(2026, 11, 14) / 1000, fetchedAt: '2026-12-14T00:00:00.000Z' });
    subscriptionStoreRates.mockResolvedValue({ store: 'app-store', regions: { XQ: { currency: 'XQQ', unitsPerUsd: 4 } } });
    listSubscriptionPricePointsByTerritory.mockResolvedValue(ladder('XQ', 'XQQ', ['10', '20', '30']));
    const done = (await events(await POST(request({ XQ: { targetPrice: 9.99, currency: 'BGN' } }), { params: Promise.resolve({ id: '123' }) }))).at(-1);
    // 9.99 BGN / 2 x 4 = XQQ 19.98 -> 20
    expect(done.data.resolved.XQ).toMatchObject({ customerPrice: '20', currency: 'XQQ' });
    expect(done.data.warningCodes.XQ).toBe('CURRENCY_CONVERTED');
    expect(done.data.warnings.XQ).toContain("no live exchange rate for XQQ; the App Store's price equalizations");
    expect(subscriptionStoreRates).toHaveBeenCalledTimes(1);
  });

  it('skips a converted territory only when no exchange rate covers both currencies', async () => {
    getExchangeRates.mockResolvedValue({ base: 'USD', rates: { EUR: 1 }, timestamp: 0, fetchedAt: '2026-12-14T00:00:00.000Z' });
    listSubscriptionPricePointsByTerritory.mockResolvedValue(ladder('BGR', 'EUR', ['4.99']));
    const done = (await events(await POST(request({ BG: { targetPrice: 9.99, currency: 'XXX' } }), { params: Promise.resolve({ id: '123' }) }))).at(-1);
    expect(done.data.resolved.BG).toBeUndefined();
    expect(done.data.skippedCodes.BG).toBe('CURRENCY_MISMATCH');
    expect(done.data.skippedReasons.BG).toBe(
      "BG is billed in EUR now, but the review priced it in XXX, and no exchange rate from XXX to EUR was found in the live exchange rates, the App Store's price equalizations or PricingKit's built-in fallback rates"
    );
  });

  it("never reads Apple's territory list when every ladder carries its currency", async () => {
    listSubscriptionPricePointsByTerritory.mockResolvedValue(ladder('USA', 'USD', ['9.99']));
    const response = await POST(request({ US: { targetPrice: 9.99, currency: 'USD' } }), { params: Promise.resolve({ id: '123' }) });
    const done = (await events(response)).at(-1);
    expect(done.data.resolved.US.currency).toBe('USD');
    expect(done.data.warnings).toEqual({});
    expect(listTerritoryCurrencies).not.toHaveBeenCalled();
  });
});

describe("POST price-points/batch: a ladder without its territory's currency", () => {
  const unreported = async (_c: unknown, _id: string, [t]: string[]) => ladder(t, undefined, ['4.99', '9.99']);

  it("takes the currency from Apple's territory list, read once per request with the run's budget, and warns", async () => {
    listSubscriptionPricePointsByTerritory.mockImplementation(unreported);
    listTerritoryCurrencies.mockResolvedValue(new Map([['USA', 'USD'], ['GBR', 'GBP']]));
    const response = await POST(
      request({ US: { targetPrice: 9.99, currency: 'USD' }, GB: { targetPrice: 4.99, currency: 'GBP' } }),
      { params: Promise.resolve({ id: '123' }) }
    );
    const done = (await events(response)).at(-1);
    expect(done.type).toBe('done');
    expect(done.data.skipped).toEqual([]);
    expect(done.data.resolved.US).toEqual({ pricePointId: 'USA-1', tierPrice: 9.99, customerPrice: '9.99', currency: 'USD' });
    expect(done.data.resolved.GB).toMatchObject({ pricePointId: 'GBR-0', currency: 'GBP' });
    expect(listTerritoryCurrencies).toHaveBeenCalledTimes(1);
    expect(listTerritoryCurrencies.mock.calls[0][1].budget).toBe(listSubscriptionPricePointsByTerritory.mock.calls[0][3].budget);
    expect(done.data.warningCodes).toEqual({ US: 'CURRENCY_FROM_APPLE_TERRITORY', GB: 'CURRENCY_FROM_APPLE_TERRITORY' });
    expect(done.data.warnings.US).toBe(
      "Apple didn't report US's currency with its price points; priced in USD, the currency Apple's territory list gives for US"
    );
  });

  it("falls back to PricingKit's territory table when Apple's territory list can't be read, and says so", async () => {
    listSubscriptionPricePointsByTerritory.mockImplementation(unreported);
    listTerritoryCurrencies.mockRejectedValue(new ApiError('Service unavailable', { status: 503, platform: 'apple' }));
    const response = await POST(request({ US: { targetPrice: 9.99, currency: 'USD' } }), { params: Promise.resolve({ id: '123' }) });
    const done = (await events(response)).at(-1);
    expect(done.type).toBe('done');
    expect(done.data.resolved.US).toMatchObject({ pricePointId: 'USA-1', currency: 'USD' });
    expect(done.data.warningCodes.US).toBe('CURRENCY_FROM_TERRITORY_TABLE');
    expect(done.data.warnings.US).toBe(
      "Apple didn't report US's currency with its price points and its territory list couldn't be read; priced in USD, the currency PricingKit's territory table gives for US"
    );
  });

  it("falls back to PricingKit's territory table when Apple's list doesn't name the territory", async () => {
    listSubscriptionPricePointsByTerritory.mockImplementation(unreported);
    listTerritoryCurrencies.mockResolvedValue(new Map([['GBR', 'GBP']]));
    const response = await POST(request({ US: { targetPrice: 9.99, currency: 'USD' } }), { params: Promise.resolve({ id: '123' }) });
    const done = (await events(response)).at(-1);
    expect(done.data.resolved.US.currency).toBe('USD');
    expect(done.data.warningCodes.US).toBe('CURRENCY_FROM_TERRITORY_TABLE');
    expect(done.data.warnings.US).toContain("Apple's territory list doesn't name US");
  });

  it('falls back to the table when the budget is spent before the territory read, without failing the run', async () => {
    listSubscriptionPricePointsByTerritory.mockImplementation(unreported);
    listTerritoryCurrencies.mockRejectedValue(
      new ApiError('Request budget exceeded', { status: 429, code: 'BUDGET_EXCEEDED', platform: 'apple', retryable: false })
    );
    const response = await POST(request({ US: { targetPrice: 9.99, currency: 'USD' } }), { params: Promise.resolve({ id: '123' }) });
    const done = (await events(response)).at(-1);
    expect(done.type).toBe('done');
    expect(done.data.warningCodes.US).toBe('CURRENCY_FROM_TERRITORY_TABLE');
  });

  it('aborts the run when Apple refuses the token on the territory read', async () => {
    listSubscriptionPricePointsByTerritory.mockImplementation(unreported);
    listTerritoryCurrencies.mockRejectedValue(new ApiError('Unauthorized', { status: 401, platform: 'apple' }));
    const response = await POST(request({ US: { targetPrice: 9.99, currency: 'USD' } }), { params: Promise.resolve({ id: '123' }) });
    expect((await events(response)).at(-1).type).toBe('error');
  });

  it("converts, never snapping across currencies, when the territory's filled-in currency differs from the review's", async () => {
    getExchangeRates.mockResolvedValue({ base: 'USD', rates: { BGN: 2, EUR: 1 }, timestamp: Date.UTC(2026, 11, 14) / 1000, fetchedAt: '2026-12-14T00:00:00.000Z' });
    listSubscriptionPricePointsByTerritory.mockImplementation(unreported);
    listTerritoryCurrencies.mockResolvedValue(new Map([['BGR', 'EUR']]));
    const response = await POST(request({ BG: { targetPrice: 9.99, currency: 'BGN' } }), { params: Promise.resolve({ id: '123' }) });
    const done = (await events(response)).at(-1);
    expect(done.data.resolved.BG.currency).toBe('EUR');
    expect(done.data.skipped).toEqual([]);
    expect(done.data.warningCodes.BG).toBe('CURRENCY_CONVERTED');
    // Both caveats: where the currency came from, and the conversion
    expect(done.data.warnings.BG).toMatch(/Apple's territory list gives for BG; BG is billed in EUR now, not BGN as reviewed: converted BGN 9.99 to EUR 4.995/);
  });

  it("prices in the review's currency, never converting, when only PricingKit's table names another (BG reviewed in EUR, territory list unreadable)", async () => {
    listSubscriptionPricePointsByTerritory.mockImplementation(unreported);
    listTerritoryCurrencies.mockRejectedValue(new ApiError('Service unavailable', { status: 503, platform: 'apple' }));
    // The table's currency for GB is GBP; the review priced it in EUR
    const response = await POST(
      request({ BG: { targetPrice: 9.99, currency: 'EUR' }, GB: { targetPrice: 4.99, currency: 'EUR' } }),
      { params: Promise.resolve({ id: '123' }) }
    );
    const done = (await events(response)).at(-1);
    expect(done.type).toBe('done');
    expect(done.data.skipped).toEqual([]);
    expect(done.data.skippedCodes).toEqual({});
    expect(done.data.resolved.BG).toEqual({ pricePointId: 'BGR-1', tierPrice: 9.99, customerPrice: '9.99', currency: 'EUR' });
    expect(done.data.resolved.GB).toEqual({ pricePointId: 'GBR-0', tierPrice: 4.99, customerPrice: '4.99', currency: 'EUR' });
    expect(getExchangeRates).not.toHaveBeenCalled();
    expect(done.data.warningCodes).toEqual({ BG: 'CURRENCY_FROM_TERRITORY_TABLE', GB: 'CURRENCY_FROM_REVIEW' });
    expect(done.data.warnings.GB).toBe(
      "Apple didn't report GB's currency with its price points and its territory list couldn't be read; priced in EUR, the review's currency (from the subscription's live price), not GBP, the currency PricingKit's territory table gives for GB"
    );
  });

  it("names the table's disagreement when Apple's territory list doesn't name the territory", async () => {
    listSubscriptionPricePointsByTerritory.mockImplementation(unreported);
    listTerritoryCurrencies.mockResolvedValue(new Map([['USA', 'USD']]));
    const response = await POST(request({ GB: { targetPrice: 4.99, currency: 'EUR' } }), { params: Promise.resolve({ id: '123' }) });
    const done = (await events(response)).at(-1);
    expect(done.data.resolved.GB.currency).toBe('EUR');
    expect(done.data.warningCodes.GB).toBe('CURRENCY_FROM_REVIEW');
    expect(done.data.warnings.GB).toContain("Apple's territory list doesn't name GB; priced in EUR, the review's currency");
    expect(done.data.warnings.GB).toContain("not GBP, the currency PricingKit's territory table gives for GB");
  });

  it("prices in the review's currency, with a warning, when neither Apple nor the table names one", async () => {
    listSubscriptionPricePointsByTerritory.mockImplementation(unreported);
    const response = await POST(request({ ZZ: { targetPrice: 9.99, currency: 'USD' } }), { params: Promise.resolve({ id: '123' }) });
    const done = (await events(response)).at(-1);
    expect(done.data.skipped).toEqual([]);
    expect(done.data.resolved.ZZ).toMatchObject({ pricePointId: 'ZZ-1', currency: 'USD' });
    expect(done.data.warningCodes.ZZ).toBe('CURRENCY_FROM_REVIEW');
    expect(done.data.warnings.ZZ).toBe(
      "Apple didn't report ZZ's currency with its price points, and neither Apple's territory list nor PricingKit's territory table names one; priced in USD, the review's currency"
    );
  });
});
