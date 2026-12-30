import { describe, it, expect, vi, beforeEach } from 'vitest';
import { NextRequest } from 'next/server';

import { appleHeaders } from '@/app/api/__tests__/helpers';
import { introOfferKey, planOfferLifecycle as planLifecycle, type OfferLifecycleInput, type StoreOffer } from '@/lib/pricing';

let signedIn = true;

const planOffers = vi.fn();
const fetchOffer = vi.fn();
const verifyProduct = vi.fn();
const constructed: unknown[] = [];
/** The offers the mocked adapter "reads"; planOfferLifecycle runs the real core planner on them */
let existing: StoreOffer[] = [];
const planOfferLifecycle = vi.fn(async (input: Omit<OfferLifecycleInput, 'existing'>) => {
  await verifyProduct(input.product);
  return planLifecycle({ ...input, existing, createdAt: '2030-01-01T00:00:00Z' });
});
vi.mock('@/lib/adapters/apple', () => ({
  AppleAdapter: class {
    constructor(options: unknown) {
      constructed.push(options);
    }
    planOffers = (...args: unknown[]) => planOffers(...args);
    verifyProduct = (...args: unknown[]) => verifyProduct(...args);
    fetchOffer = (...args: unknown[]) => fetchOffer(...args);
    planOfferLifecycle = (input: Omit<OfferLifecycleInput, 'existing'>) => planOfferLifecycle(input);
  },
}));

const getExchangeRates = vi.fn();
vi.mock('@/lib/exchange-rates/client', () => ({ getExchangeRates: () => getExchangeRates() }));

import { POST } from '../route';

const call = (body: unknown, id = '123') =>
  POST(new NextRequest(`http://localhost/api/apple/subscriptions/${id}/offers/plan`, { method: 'POST', headers: { 'content-type': 'application/json', ...(signedIn ? appleHeaders() : {}) }, body: JSON.stringify(body) }), { params: Promise.resolve({ id }) });

const create = { action: 'create', offerCode: 'example_half', name: 'Half', mode: 'PAY_UP_FRONT', duration: 'P1Y', pricing: { type: 'percentOfCurrent', percent: '50', basis: 'totalOverDuration', snap: 'nearest' } };

beforeEach(() => {
  signedIn = true;
  planOffers.mockReset();
  planOffers.mockResolvedValue({ changeSet: { ops: [] }, hash: '0123456789abcdef', entries: [{ action: 'create' }] });
  fetchOffer.mockReset();
  verifyProduct.mockReset();
  verifyProduct.mockResolvedValue(undefined);
  constructed.length = 0;
  planOfferLifecycle.mockClear();
  getExchangeRates.mockReset();
  getExchangeRates.mockRejectedValue(new Error('no operator key'));
  existing = [offerCode(true), intro(), winBack()];
});

const US = { currency: 'USD', amount: '29.99', pricePointId: 'us-2999' };
const offerCode = (active: boolean): StoreOffer => ({
  kind: 'apple.offerCode',
  storeId: 'oc-1',
  key: 'EXAMPLE-NEWSLETTER-50',
  name: 'Newsletter 50',
  mode: 'PAY_UP_FRONT',
  duration: 'P1Y',
  eligibility: { type: 'apple.offerCode', customerEligibilities: ['NEW'], offerEligibility: 'STACK_WITH_INTRO_OFFERS' },
  status: { active },
  prices: { US },
});
const intro = (end?: string): StoreOffer => ({
  kind: 'apple.intro',
  storeId: 'intro-group',
  key: `intro:PAY_UP_FRONT:P1M:1:2030-01-01:${end ?? ''}`,
  mode: 'PAY_UP_FRONT',
  duration: 'P1M',
  periods: 1,
  eligibility: { type: 'apple.intro' },
  schedule: { start: '2030-01-01', ...(end ? { end } : {}) },
  storeRefs: { US: 'intro-us' },
  prices: { US },
});
const INTRO_KEY = introOfferKey({ mode: 'PAY_UP_FRONT', duration: 'P1M', start: '2030-01-01' });
const winBack = (end?: string): StoreOffer => ({
  kind: 'apple.winBack',
  storeId: 'wb-1',
  key: 'example_winback',
  mode: 'PAY_UP_FRONT',
  duration: 'P1Y',
  eligibility: { type: 'apple.winBack', paidSubscriptionDurationInMonths: 3, timeSinceLastSubscribedInMonths: { minimum: 1, maximum: 12 } },
  schedule: { start: '2030-01-01', ...(end ? { end } : {}) },
  status: { priority: 'HIGH' },
  prices: { US },
});

describe('POST offers/plan', () => {
  it('returns 401 without a token and reads nothing', async () => {
    signedIn = false;
    expect((await call(create)).status).toBe(401);
    expect(constructed).toHaveLength(0);
  });

  it('plans a promotional offer for the signed-in app from the rule', async () => {
    const response = await call(create);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ changeSet: { ops: [] }, hash: '0123456789abcdef', entry: { action: 'create' } });
    const [{ app, offers }] = planOffers.mock.calls[0];
    expect(app).toEqual({ bundleId: 'com.example.test' });
    expect(offers[0]).toMatchObject({ id: 'example_half', name: 'Half', kind: 'apple.promo', mode: 'PAY_UP_FRONT', duration: 'P1Y', pricing: { percent: '50', basis: 'totalOverDuration' } });
  });

  it('re-prices an existing promo with its own terms', async () => {
    fetchOffer.mockResolvedValue({ kind: 'apple.promo', storeId: 'p1', key: 'example_half', name: 'Half', mode: 'PAY_UP_FRONT', duration: 'P6M', periods: 1, prices: {} });
    const response = await call({ action: 'updatePrices', offer: 'p1', pricing: { type: 'percentOfCurrent', percent: '40', basis: 'perPeriod', snap: 'floor' } });
    expect(response.status).toBe(200);
    expect(planOffers.mock.calls[0][0].offers[0]).toMatchObject({ id: 'example_half', duration: 'P6M', pricing: { percent: '40', snap: 'floor' } });
    fetchOffer.mockResolvedValue(null);
    expect((await call({ action: 'updatePrices', offer: 'nope', pricing: { type: 'percentOfCurrent', percent: '40', basis: 'perPeriod' } })).status).toBe(404);
  });

  it('plans a strategy-priced or fixed promo, and percent with rounding (PRI-257)', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const strategy = { type: 'strategy', strategy: 'custom', base: { territory: 'US', amount: '29.99' }, multipliers: { US: '1', IN: '0.4' }, rounding: 'nearest-99', snap: 'floor' };
    expect((await call({ ...create, pricing: strategy })).status).toBe(200);
    expect(planOffers.mock.calls[0][0].offers[0].pricing).toEqual(strategy);
    expect((await call({ ...create, pricing: { type: 'fixed', prices: { US: '19.99', GB: '15.99' } } })).status).toBe(200);
    expect(planOffers.mock.calls[1][0].offers[0].pricing).toEqual({ type: 'fixed', prices: { US: '19.99', GB: '15.99' } });
    expect((await call({ ...create, pricing: { ...create.pricing, rounding: 'round-up' } })).status).toBe(200);
    expect(planOffers.mock.calls[2][0].offers[0].pricing).toMatchObject({ type: 'percentOfCurrent', rounding: 'round-up' });
  });

  it("prices a strategy rule at the operator's exchange rates, recorded in the rule with their date", async () => {
    getExchangeRates.mockResolvedValue({ base: 'USD', rates: { USD: 1, INR: 83.25, GBP: 0.79, bad: 2, XXX: 0 }, timestamp: Date.parse('2030-01-02T10:00:00Z') / 1000, fetchedAt: '2030-01-02T11:00:00Z' });
    const strategy = { type: 'strategy', strategy: 'ppp', base: { territory: 'US', amount: '29.99' }, rounding: 'none' };
    expect((await call({ ...create, pricing: strategy })).status).toBe(200);
    expect(planOffers.mock.calls[0][0].offers[0].pricing).toEqual({ ...strategy, exchangeRates: { USD: '1', INR: '83.25', GBP: '0.79' }, exchangeRatesAsOf: '2030-01-02' });
    // Rates the rule names itself are kept; percent rules never read rates
    const own = { ...strategy, exchangeRates: { INR: '80' } };
    expect((await call({ ...create, pricing: own })).status).toBe(200);
    expect(planOffers.mock.calls[1][0].offers[0].pricing).toEqual(own);
    getExchangeRates.mockClear();
    expect((await call(create)).status).toBe(200);
    expect(getExchangeRates).not.toHaveBeenCalled();
  });

  it('refuses a strategy or fixed rule the core would refuse, before planning', async () => {
    // custom without multipliers; no base territory; an unknown strategy; a lower-case territory; unknown rounding
    for (const pricing of [
      { type: 'strategy', strategy: 'custom', base: { territory: 'US', amount: '29.99' } },
      { type: 'strategy', strategy: 'ppp', base: { amount: '29.99' } },
      { type: 'strategy', strategy: 'nearest-tier', base: { territory: 'US', amount: '29.99' } },
      { type: 'fixed', prices: { us: '19.99' } },
      { type: 'fixed', prices: {} },
      { ...create.pricing, rounding: 'nearest-tier' },
    ]) {
      expect((await call({ ...create, pricing })).status).toBe(400);
    }
    expect((await call({ ...create, pricing: undefined })).status).toBe(400);
    expect(planOffers).not.toHaveBeenCalled();
  });

  it('refuses bad input before reading anything', async () => {
    expect((await call({ ...create, pricing: { ...create.pricing, percent: '150' } })).status).toBe(400);
    expect((await call({ ...create, mode: 'FREE_TRIAL' })).status).toBe(400);
    expect((await call({ ...create, extra: 1 })).status).toBe(400);
    expect((await call(create, 'com.example.sub')).status).toBe(400);
    expect(planOffers).not.toHaveBeenCalled();
  });

  it('refuses a subscription from another app on the same key before planning', async () => {
    const { ApiError } = await import('@/lib/utils/api-error');
    verifyProduct.mockRejectedValue(new ApiError('not this app', { status: 409, code: 'APP_MISMATCH', platform: 'apple', retryable: false }));
    const response = await call(create);
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ code: 'APP_MISMATCH' });
    expect(verifyProduct).toHaveBeenCalledWith({ platform: 'apple', type: 'subscription', id: '123' });
    expect(planOffers).not.toHaveBeenCalled();
  });
});

describe('POST offers/plan: ending and re-activating offers', () => {
  const opOf = async (response: Response) => {
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.hash).toMatch(/^[0-9a-f]{32}$/);
    expect(body.changeSet.ops).toHaveLength(1);
    return body.changeSet.ops[0];
  };

  it('deactivates and re-activates an offer code', async () => {
    const off = await opOf(await call({ action: 'deactivate', kind: 'apple.offerCode', offer: 'EXAMPLE-NEWSLETTER-50' }));
    expect(off).toMatchObject({ kind: 'deactivateOffer', target: { offer: { kind: 'apple.offerCode', key: 'EXAMPLE-NEWSLETTER-50' } }, before: { active: true }, after: { active: false } });
    expect(planOfferLifecycle).toHaveBeenCalledWith({ app: { bundleId: 'com.example.test' }, product: { platform: 'apple', type: 'subscription', id: '123' }, kind: 'apple.offerCode', key: 'EXAMPLE-NEWSLETTER-50', action: 'deactivate' });
    expect(verifyProduct).toHaveBeenCalledWith({ platform: 'apple', type: 'subscription', id: '123' });
    existing = [offerCode(false)];
    const on = await opOf(await call({ action: 'activate', kind: 'apple.offerCode', offer: 'oc-1' }));
    expect(on).toMatchObject({ kind: 'activateOffer', after: { active: true } });
  });

  it('ends an introductory or win-back offer on the given date, and re-activates it by removing the end date', async () => {
    const endIntro = await opOf(await call({ action: 'deactivate', kind: 'apple.intro', offer: INTRO_KEY, endDate: '2030-02-01' }));
    expect(endIntro).toMatchObject({ kind: 'deactivateOffer', target: { offer: { kind: 'apple.intro', key: INTRO_KEY } }, after: { schedule: { start: '2030-01-01', end: '2030-02-01' } } });
    const endWinBack = await opOf(await call({ action: 'deactivate', kind: 'apple.winBack', offer: 'example_winback', endDate: '2030-02-01' }));
    expect(endWinBack).toMatchObject({ kind: 'deactivateOffer', after: { schedule: { end: '2030-02-01' } } });

    existing = [intro('2030-02-01'), winBack('2030-02-01')];
    const onIntro = await opOf(await call({ action: 'activate', kind: 'apple.intro', offer: INTRO_KEY }));
    expect(onIntro).toMatchObject({ kind: 'activateOffer', before: { schedule: { end: '2030-02-01' } }, after: { schedule: { start: '2030-01-01' } } });
    expect(onIntro.after.schedule.end).toBeUndefined();
    const onWinBack = await opOf(await call({ action: 'activate', kind: 'apple.winBack', offer: 'example_winback' }));
    expect(onWinBack.after.schedule.end).toBeUndefined();
  });

  it('answers a planner refusal as 422 OFFER_LIFECYCLE_REFUSED with no plan', async () => {
    for (const body of [
      { action: 'activate', kind: 'apple.offerCode', offer: 'EXAMPLE-NEWSLETTER-50' }, // already active
      { action: 'activate', kind: 'apple.winBack', offer: 'example_winback' }, // has no end date
      { action: 'deactivate', kind: 'apple.offerCode', offer: 'EXAMPLE-UNKNOWN' }, // unknown key
      { action: 'deactivate', kind: 'apple.intro', offer: 'intro:PAY_UP_FRONT:P1M:1:2030-01-01:', endDate: '2030-02-01' }, // the list key, not the offer key
    ]) {
      const response = await call(body);
      expect(response.status).toBe(422);
      const json = await response.json();
      expect(json).toMatchObject({ code: 'OFFER_LIFECYCLE_REFUSED' });
      expect(json.changeSet).toBeUndefined();
      expect(json.hash).toBeUndefined();
    }
  });

  it('never plans a promotional offer, a delete or a bad end date, before reading anything', async () => {
    for (const body of [
      { action: 'deactivate', kind: 'apple.promo', offer: 'example_half' },
      { action: 'activate', kind: 'apple.promo', offer: 'example_half' },
      { action: 'delete', kind: 'apple.winBack', offer: 'example_winback' },
      { action: 'deactivate', kind: 'apple.intro', offer: INTRO_KEY }, // no end date
      { action: 'deactivate', kind: 'apple.winBack', offer: 'example_winback', endDate: '2030-02-30' },
      { action: 'deactivate', kind: 'apple.winBack', offer: 'example_winback', endDate: '01/02/2030' },
      { action: 'deactivate', kind: 'apple.offerCode', offer: 'EXAMPLE-NEWSLETTER-50', endDate: '2030-02-01' }, // codes have no end date
      { action: 'activate', kind: 'apple.winBack', offer: 'example_winback', endDate: '2030-02-01' },
      { action: 'deactivate', kind: 'apple.offerCode', offer: '' },
      { action: 'deactivate', kind: 'apple.offerCode', offer: 'x'.repeat(201) },
    ]) {
      expect((await call(body)).status, JSON.stringify(body)).toBe(400);
    }
    expect(constructed).toHaveLength(0);
    expect(planOfferLifecycle).not.toHaveBeenCalled();
  });
});
