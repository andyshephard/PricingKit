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

const assertSubscriptionInApp = vi.fn(async (..._args: unknown[]) => {});
vi.mock('@/lib/apple-connect/ownership', () => ({ assertSubscriptionInApp: (...args: unknown[]) => assertSubscriptionInApp(...args) }));

const getExchangeRates = vi.fn();
vi.mock('@/lib/exchange-rates/client', () => ({ getExchangeRates: (...args: unknown[]) => getExchangeRates(...args) }));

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
    expect(done.data.warnings).toBeUndefined();
    expect(getExchangeRates).not.toHaveBeenCalled();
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
      "BG is billed in EUR now, not BGN as reviewed: converted BGN 9.99 to EUR 4.995 at 1 EUR = 2 BGN (Open Exchange Rates of 2026-12-14), then snapped to Apple's nearest EUR price point"
    );
    expect(getExchangeRates).toHaveBeenCalledTimes(1);
  });

  it('converts with the built-in rates, and names them, when the live rates are unavailable', async () => {
    getExchangeRates.mockRejectedValue(new Error('no key'));
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    listSubscriptionPricePointsByTerritory.mockResolvedValue(ladder('BGR', 'EUR', ['4.99', '9.99', '19.99']));
    const done = (await events(await POST(request({ BG: { targetPrice: 9.99, currency: 'BGN' } }), { params: Promise.resolve({ id: '123' }) }))).at(-1);
    warnSpy.mockRestore();
    expect(done.data.resolved.BG.currency).toBe('EUR');
    expect(done.data.resolved.BG.pricePointId).toBe('BGR-0');
    expect(done.data.warnings.BG).toMatch(/\(built-in fallback rates of \d{4}-\d{2}-\d{2}\)/);
  });

  it('skips a converted territory only when no exchange rate covers both currencies', async () => {
    getExchangeRates.mockResolvedValue({ base: 'USD', rates: { EUR: 1 }, timestamp: 0, fetchedAt: '2026-12-14T00:00:00.000Z' });
    listSubscriptionPricePointsByTerritory.mockResolvedValue(ladder('BGR', 'EUR', ['4.99']));
    const done = (await events(await POST(request({ BG: { targetPrice: 9.99, currency: 'XXX' } }), { params: Promise.resolve({ id: '123' }) }))).at(-1);
    expect(done.data.resolved.BG).toBeUndefined();
    expect(done.data.skippedCodes.BG).toBe('CURRENCY_MISMATCH');
    expect(done.data.skippedReasons.BG).toBe('BG is billed in EUR now, but the review priced it in XXX, and no exchange rate from XXX to EUR was found');
  });

  it("skips a territory whose currency Apple didn't report", async () => {
    listSubscriptionPricePointsByTerritory.mockResolvedValue(ladder('USA', undefined, ['9.99']));
    const response = await POST(request({ US: { targetPrice: 9.99, currency: 'USD' } }), { params: Promise.resolve({ id: '123' }) });
    const done = (await events(response)).at(-1);
    expect(done.data.resolved).toEqual({});
    expect(done.data.skippedCodes.US).toBe('CURRENCY_UNKNOWN');
  });
});
