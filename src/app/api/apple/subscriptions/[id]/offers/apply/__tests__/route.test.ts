import { describe, it, expect, vi, beforeEach } from 'vitest';
import { NextRequest } from 'next/server';
import { planOfferChanges, planOfferLifecycle, type ChangeSet, type OfferPlanInput, type StoreOffer } from '@/lib/pricing';

import { appleHeaders } from '@/app/api/__tests__/helpers';

let signedIn = true;

const applyOffer = vi.fn();
const fetchOffers = vi.fn();
const verifyProduct = vi.fn();
vi.mock('@/lib/adapters/apple', () => ({
  AppleAdapter: class {
    platform = 'apple';
    verifyProduct = (...args: unknown[]) => verifyProduct(...args);
    fetchOffers = (...args: unknown[]) => fetchOffers(...args);
    applyOffer = (...args: unknown[]) => applyOffer(...args);
    fetchState = async () => {
      throw new Error('not expected');
    };
    apply = async () => {
      throw new Error('not expected');
    };
    resolvePricePoints = async () => ({ resolved: {}, unresolved: {} });
    inverse = () => ({ notReversible: 'n/a' });
  },
}));

import { POST } from '../route';

function makePlan(id = '123', bundleId = 'com.example.test', over: Partial<OfferPlanInput['spec']> = {}) {
  const product = { platform: 'apple' as const, type: 'subscription' as const, id };
  const input: OfferPlanInput = {
    spec: {
      id: 'example_half',
      productRef: product,
      kind: 'apple.promo',
      mode: 'PAY_UP_FRONT',
      duration: 'P1Y',
      pricing: { type: 'percentOfCurrent', percent: '50', basis: 'totalOverDuration', snap: 'nearest' },
      territories: 'all',
      syncWithBase: true,
      ...over,
    } as OfferPlanInput['spec'],
    billingPeriod: 'P1Y',
    base: { product, capturedAt: 'x', territories: { US: { territory: 'US', currency: 'USD', current: { currency: 'USD', amount: '59.99' } } } },
    ladders: { US: { currency: 'USD', points: [{ id: 'us-2999', customerPrice: '29.99' }] } },
    existing: [],
  };
  return planOfferChanges({ app: { bundleId }, inputs: [input], createdAt: '2030-01-01T00:00:00Z' });
}

const call = (body: unknown, id = '123') =>
  POST(new NextRequest(`http://localhost/api/apple/subscriptions/${id}/offers/apply`, { method: 'POST', headers: { 'content-type': 'application/json', ...(signedIn ? appleHeaders() : {}) }, body: JSON.stringify(body) }), { params: Promise.resolve({ id }) });

beforeEach(() => {
  signedIn = true;
  applyOffer.mockReset();
  applyOffer.mockResolvedValue({ createdOfferId: 'promo-1' });
  fetchOffers.mockReset();
  fetchOffers.mockResolvedValue([]);
  verifyProduct.mockReset();
  verifyProduct.mockResolvedValue(undefined);
});

describe('POST offers/apply', () => {
  it('returns 401 without a token and sends nothing', async () => {
    signedIn = false;
    const plan = makePlan();
    expect((await call({ changeSet: plan.changeSet, confirm: plan.hash })).status).toBe(401);
    expect(fetchOffers).not.toHaveBeenCalled();
    expect(applyOffer).not.toHaveBeenCalled();
  });

  it('applies the confirmed plan and returns the run log', async () => {
    const plan = makePlan();
    const response = await call({ changeSet: plan.changeSet, confirm: plan.hash });
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.run).toMatchObject({ kind: 'pricingkit.applyRun', status: 'completed' });
    expect(body.summary).toMatchObject({ ok: 1 });
    expect(applyOffer).toHaveBeenCalledTimes(1);
  });

  it('refuses a plan whose confirm hash does not match', async () => {
    const plan = makePlan();
    const response = await call({ changeSet: plan.changeSet, confirm: 'f'.repeat(32) });
    expect(response.status).toBe(409);
    // Only a 32-digit SHA-256 hash is a confirm hash at all (no 16-digit FNV)
    expect((await call({ changeSet: plan.changeSet, confirm: 'f'.repeat(16) })).status).toBe(400);
    expect(JSON.stringify(await response.json())).not.toContain(plan.hash);
    expect(applyOffer).not.toHaveBeenCalled();
    expect((await call({ changeSet: plan.changeSet })).status).toBe(400);
  });

  it('refuses plans for another subscription or app, and ops the web app does not apply', async () => {
    const other = makePlan('456');
    expect((await call({ changeSet: other.changeSet, confirm: other.hash })).status).toBe(400);
    const otherApp = makePlan('123', 'com.example.other');
    expect((await call({ changeSet: otherApp.changeSet, confirm: otherApp.hash })).status).toBe(409);
    const plan = makePlan();
    const op = plan.changeSet.ops[0] as ChangeSet['ops'][number] & { kind: string };
    const deletePlan = { ...plan.changeSet, ops: [{ ...op, kind: 'deleteOffer' }] };
    expect((await call({ changeSet: deletePlan, confirm: plan.hash })).status).toBe(400);
    expect(applyOffer).not.toHaveBeenCalled();
  });

  it('refuses crafted intro, offer code and win-back creates: the web app applies promotional offers only', async () => {
    const crafted = [
      makePlan('123', 'com.example.test', { kind: 'apple.intro', schedule: { start: '2030-02-01' } }),
      makePlan('123', 'com.example.test', {
        id: 'EXAMPLE-CODE',
        kind: 'apple.offerCode',
        eligibility: { type: 'apple.offerCode', customerEligibilities: ['NEW'], offerEligibility: 'STACK_WITH_INTRO_OFFERS' },
      }),
      makePlan('123', 'com.example.test', {
        id: 'example_winback',
        kind: 'apple.winBack',
        schedule: { start: '2030-02-01' },
        eligibility: { type: 'apple.winBack', paidSubscriptionDurationInMonths: 1, timeSinceLastSubscribedInMonths: { minimum: 1, maximum: 6 } },
      }),
    ];
    for (const plan of crafted) {
      expect(plan.changeSet.ops).toHaveLength(1);
      const response = await call({ changeSet: plan.changeSet, confirm: plan.hash });
      expect(response.status).toBe(400);
      expect((await response.json()).error).toMatch(/only promotional offer creates and price updates/);
    }
    expect(verifyProduct).not.toHaveBeenCalled();
    expect(applyOffer).not.toHaveBeenCalled();
  });

  it("refuses a subscription from another app on the same key (APP_MISMATCH) before reading offers", async () => {
    const { ApiError } = await import('@/lib/utils/api-error');
    verifyProduct.mockRejectedValue(new ApiError('Subscription 123 does not belong to com.example.test', { status: 409, code: 'APP_MISMATCH', platform: 'apple', retryable: false }));
    const plan = makePlan();
    const response = await call({ changeSet: plan.changeSet, confirm: plan.hash });
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ code: 'APP_MISMATCH' });
    expect(fetchOffers).not.toHaveBeenCalled();
    expect(applyOffer).not.toHaveBeenCalled();
  });
});

describe('POST offers/apply: ending and re-activating offers', () => {
  const US = { currency: 'USD', amount: '29.99', pricePointId: 'us-2999' };
  const product = { platform: 'apple' as const, type: 'subscription' as const, id: '123' };
  const offerCode: StoreOffer = {
    kind: 'apple.offerCode',
    storeId: 'oc-1',
    key: 'EXAMPLE-NEWSLETTER-50',
    mode: 'PAY_UP_FRONT',
    duration: 'P1Y',
    eligibility: { type: 'apple.offerCode', customerEligibilities: ['NEW'], offerEligibility: 'STACK_WITH_INTRO_OFFERS' },
    status: { active: true },
    prices: { US },
  };
  const winBack: StoreOffer = {
    kind: 'apple.winBack',
    storeId: 'wb-1',
    key: 'example_winback',
    mode: 'PAY_UP_FRONT',
    duration: 'P1Y',
    eligibility: { type: 'apple.winBack', paidSubscriptionDurationInMonths: 3, timeSinceLastSubscribedInMonths: { minimum: 1, maximum: 12 } },
    schedule: { start: '2030-01-01' },
    status: { priority: 'HIGH' },
    prices: { US },
  };
  const intro: StoreOffer = {
    kind: 'apple.intro',
    storeId: 'intro-group',
    key: 'intro:PAY_UP_FRONT:P1M:1:2030-01-01:',
    mode: 'PAY_UP_FRONT',
    duration: 'P1M',
    periods: 1,
    eligibility: { type: 'apple.intro' },
    schedule: { start: '2030-01-01' },
    storeRefs: { US: 'intro-us' },
    prices: { US },
  };
  const lifecycle = (offer: StoreOffer, key: string, endDate?: string) =>
    planOfferLifecycle({ app: { bundleId: 'com.example.test' }, product, existing: [offer], kind: offer.kind as 'apple.intro', key, action: 'deactivate', ...(endDate ? { endDate } : {}), createdAt: '2030-01-01T00:00:00Z' });

  it.each([
    ['an offer code', offerCode, 'EXAMPLE-NEWSLETTER-50', undefined],
    ['a win-back offer', winBack, 'example_winback', '2030-02-01'],
    ['an introductory offer', intro, 'intro:PAY_UP_FRONT:P1M:1:2030-01-01', '2030-02-01'],
  ] as const)('applies the confirmed end of %s', async (_name, offer, key, endDate) => {
    fetchOffers.mockResolvedValue([offer]);
    applyOffer.mockResolvedValue({});
    const plan = lifecycle(offer, key, endDate);
    expect(plan.changeSet.ops[0]).toMatchObject({ kind: 'deactivateOffer' });
    const response = await call({ changeSet: plan.changeSet, confirm: plan.hash });
    expect(response.status).toBe(200);
    expect((await response.json()).summary).toMatchObject({ ok: 1 });
    expect(verifyProduct).toHaveBeenCalledWith(product);
    expect(applyOffer).toHaveBeenCalledTimes(1);
    expect(applyOffer.mock.calls[0][0]).toMatchObject({ kind: 'deactivateOffer' });
  });

  it('applies a re-activation (activateOffer)', async () => {
    fetchOffers.mockResolvedValue([{ ...offerCode, status: { active: false } }]);
    applyOffer.mockResolvedValue({});
    const plan = planOfferLifecycle({ app: { bundleId: 'com.example.test' }, product, existing: [{ ...offerCode, status: { active: false } }], kind: 'apple.offerCode', key: 'EXAMPLE-NEWSLETTER-50', action: 'activate' });
    const response = await call({ changeSet: plan.changeSet, confirm: plan.hash });
    expect(response.status).toBe(200);
    expect(applyOffer.mock.calls[0][0]).toMatchObject({ kind: 'activateOffer' });
  });

  it('refuses a delete, a crafted promo deactivate, another subscription and a wrong hash before any store request', async () => {
    const del = planOfferLifecycle({ app: { bundleId: 'com.example.test' }, product, existing: [winBack], kind: 'apple.winBack', key: 'example_winback', action: 'delete' });
    expect(del.changeSet.ops[0]).toMatchObject({ kind: 'deleteOffer' });
    const delResponse = await call({ changeSet: del.changeSet, confirm: del.hash });
    expect(delResponse.status).toBe(400);
    expect((await delResponse.json()).error).toMatch(/can be applied here/);

    // A promo has no active switch: the planner refuses it, so craft the op from an offer code's
    const code = lifecycle(offerCode, 'EXAMPLE-NEWSLETTER-50');
    const op = code.changeSet.ops[0] as ChangeSet['ops'][number] & { target: { offer: { kind: string } } };
    const promo = { ...code.changeSet, ops: [{ ...op, target: { ...op.target, offer: { ...op.target.offer, kind: 'apple.promo' } } }] };
    expect((await call({ changeSet: promo, confirm: code.hash })).status).toBe(400);

    const other = planOfferLifecycle({ app: { bundleId: 'com.example.test' }, product: { ...product, id: '456' }, existing: [offerCode], kind: 'apple.offerCode', key: 'EXAMPLE-NEWSLETTER-50', action: 'deactivate' });
    expect((await call({ changeSet: other.changeSet, confirm: other.hash })).status).toBe(400);

    const wrong = await call({ changeSet: code.changeSet, confirm: 'e'.repeat(32) });
    expect(wrong.status).toBe(409);
    expect(JSON.stringify(await wrong.json())).not.toContain(code.hash);

    expect(fetchOffers).not.toHaveBeenCalled();
    expect(applyOffer).not.toHaveBeenCalled();
  });
});
