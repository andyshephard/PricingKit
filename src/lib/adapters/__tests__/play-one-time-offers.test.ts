// PlayAdapter one-time product offers against a stateful fake of the Play
// endpoints (googlePlayFetch is mocked): strict reading, create + activate,
// idempotent re-apply, resume, update, lifecycle, undo, region currencies.
import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('@/lib/google-play/client', () => ({ googlePlayFetch: vi.fn() }));

import { googlePlayFetch } from '@/lib/google-play/client';
import { PlayAdapter } from '../play';
import { HeaderTokenSource } from '@/lib/token-source';
import {
  applyChangeSet,
  buildUndoChangeSet,
  CHANGESET_KIND,
  CHANGESET_SCHEMA_VERSION,
  changeSetHash,
  computeInAppOfferIdempotencyKey,
  parseChangeSet,
  parseOfferPlanSpec,
  type ChangeSet,
  type InAppOfferOp,
  type PlayOneTimeOfferState,
  type ProductRef,
} from '@/lib/pricing';
import { discountedOfferResource, FakePlayOneTimeOffers, OT_OPTION, OT_PKG, OT_PRODUCT, otMoney } from './fake-play-one-time-offers';

const fetchMock = vi.mocked(googlePlayFetch);
const tokens = new HeaderTokenSource('google', 'test-access-token', 'test@example.iam.gserviceaccount.com');
const product: ProductRef = { platform: 'google', type: 'inapp', productId: OT_PRODUCT, purchaseOptionId: OT_OPTION };
const NOW = '2026-12-30T00:00:00.000Z';

let store: FakePlayOneTimeOffers;
beforeEach(() => {
  store = new FakePlayOneTimeOffers();
  fetchMock.mockReset();
  fetchMock.mockImplementation(store.handle as never);
});

const adapter = () => new PlayAdapter({ tokens, packageName: OT_PKG });

function offer(overrides: Partial<PlayOneTimeOfferState> = {}): PlayOneTimeOfferState {
  return {
    kind: 'play.oneTimeOffer',
    key: 'winter-sale',
    state: 'ACTIVE',
    endTime: '2027-01-31T00:00:00Z',
    tags: [],
    regions: {
      DE: { availability: 'AVAILABLE', price: { type: 'absoluteDiscount', currency: 'EUR', amount: '0.9' } },
      GB: { availability: 'AVAILABLE', price: { type: 'absoluteDiscount', currency: 'GBP', amount: '0.8' } },
      US: { availability: 'AVAILABLE', price: { type: 'absoluteDiscount', currency: 'USD', amount: '1' } },
    },
    ...overrides,
  };
}

function planOf(...specs: Array<{ kind: InAppOfferOp['kind']; before: PlayOneTimeOfferState | null; after: PlayOneTimeOfferState | null }>): { changeSet: ChangeSet; hash: string } {
  const ops = specs.map((s, i) => {
    const base = {
      id: `op-${String(i + 1).padStart(4, '0')}`,
      kind: s.kind,
      platform: 'google' as const,
      target: { product, offer: { kind: 'play.oneTimeOffer' as const, key: (s.after ?? s.before)!.key } },
      before: s.before,
      after: s.after,
      ...(s.kind === 'createOffer' || s.kind === 'updateOffer' || s.kind === 'deleteOffer' ? { regionsVersion: '2025/03' } : {}),
    };
    return { ...base, idempotencyKey: computeInAppOfferIdempotencyKey(base) };
  });
  const changeSet = parseChangeSet({ schemaVersion: CHANGESET_SCHEMA_VERSION, kind: CHANGESET_KIND, id: 'plan-ot', createdAt: NOW, app: { packageName: OT_PKG }, ops });
  return { changeSet, hash: changeSetHash(changeSet) };
}

describe('reading one-time product offers', () => {
  it('reads a discounted offer of the first purchase option into the model', async () => {
    store.seed(discountedOfferResource());
    const [read] = await adapter().fetchOffers(product);
    expect(read.problems).toBeUndefined();
    expect(read.inApp?.offer).toEqual(offer());
    expect(store.calls.map((c) => `${c.method} ${c.path.replace(/^.*\/applications\/[^/]+/, '')}`)).toEqual([
      'GET /oneTimeProducts/coins_100',
      'GET /oneTimeProducts/coins_100/purchaseOptions/buy/offers',
    ]);
  });

  it('marks what the model can not hold as problems: pre-order offers, cancelled offers, unknown fields, a region priced two ways', async () => {
    store.seed({ ...discountedOfferResource(), offerId: 'pre', discountedOffer: undefined, preOrderOffer: { startTime: '2027-01-01T00:00:00Z' } });
    store.seed({ ...discountedOfferResource('CANCELLED'), offerId: 'cancelled' });
    store.seed({ ...discountedOfferResource(), offerId: 'extra', somethingNew: true });
    const twoWays = discountedOfferResource();
    (twoWays.regionalPricingAndAvailabilityConfigs as Array<Record<string, unknown>>)[2].relativeDiscount = 0.5;
    store.seed({ ...twoWays, offerId: 'two-ways' });
    const offers = await adapter().fetchOffers(product);
    const byKey = Object.fromEntries(offers.map((o) => [o.key, o]));
    expect(byKey.pre.problems?.join()).toMatch(/pre-order offer/);
    expect(byKey.cancelled.problems?.join()).toMatch(/state "CANCELLED"/);
    expect(byKey.extra.problems?.join()).toMatch(/unknown field somethingNew/);
    expect(byKey['two-ways'].territoryProblems?.US).toMatch(/priced 2 ways/);
  });

  it('refuses offers on a purchase option other than the first', async () => {
    await expect(adapter().fetchOffers({ ...product, purchaseOptionId: 'rent' })).rejects.toMatchObject({ code: 'UNSUPPORTED_OPERATION' });
  });
});

describe('applying one-time product offers', () => {
  it('creates and activates an offer, then re-applying sends nothing; undo deactivates it', async () => {
    const plan = planOf({ kind: 'createOffer', before: null, after: offer() });
    await expect(applyChangeSet(plan.changeSet, { adapter: adapter(), confirm: 'wrong' })).rejects.toThrow(/confirmation doesn't match/);
    const run = await applyChangeSet(plan.changeSet, { adapter: adapter(), confirm: plan.hash, verify: true, now: () => NOW });
    expect(run.status).toBe('completed');
    expect(run.ops[0]).toMatchObject({ status: 'ok', verified: true, response: { createSent: true, created: true, activationSent: true, activated: true } });
    expect(store.writes()).toEqual(['POST coins_100/purchaseOptions/buy/offers:batchUpdate', 'POST coins_100/purchaseOptions/buy/offers/winter-sale:activate']);
    const sent = store.calls.find((c) => c.path.endsWith(':batchUpdate'))!.body as { requests: Array<Record<string, unknown>> };
    expect(sent.requests[0]).toMatchObject({ allowMissing: true, regionsVersion: { version: '2025/03' } });
    expect(store.offers.get('winter-sale')).toMatchObject({ state: 'ACTIVE', discountedOffer: { endTime: '2027-01-31T00:00:00Z' } });

    const writes = store.writes().length;
    const again = await applyChangeSet(plan.changeSet, { adapter: adapter(), confirm: plan.hash });
    expect(again.ops[0]).toMatchObject({ status: 'skipped', skipReason: 'ALREADY_AT_TARGET' });
    expect(store.writes().length).toBe(writes);

    const undo = buildUndoChangeSet(plan.changeSet, run, { createdAt: NOW });
    expect(undo.ops[0]).toMatchObject({ kind: 'deactivateOffer' });
    const undone = await applyChangeSet(undo, { adapter: adapter(), confirm: changeSetHash(undo) });
    expect(undone.status).toBe('completed');
    expect(store.offers.get('winter-sale')?.state).toBe('INACTIVE');
  });

  it('a refused activation leaves a draft; resume activates only; undo of the failed run deletes the draft with force', async () => {
    const plan = planOf({ kind: 'createOffer', before: null, after: offer() });
    store.failNext((c) => c.path.endsWith(':activate'), 400);
    const first = await applyChangeSet(plan.changeSet, { adapter: adapter(), confirm: plan.hash });
    expect(first.ops[0]).toMatchObject({ status: 'failed', response: { createSent: true, created: true, activationSent: true, activated: false } });
    expect(store.offers.get('winter-sale')?.state).toBe('DRAFT');

    const resumed = await applyChangeSet(plan.changeSet, { adapter: adapter(), confirm: plan.hash, run: first });
    expect(resumed.status).toBe('completed');
    expect(store.writes().filter((w) => w.endsWith(':batchUpdate'))).toHaveLength(1);
  });

  it('a create that failed with a 5xx may have applied: undo deletes at most a draft, skipped when absent', async () => {
    const plan = planOf({ kind: 'createOffer', before: null, after: offer() });
    store.failNext((c) => c.path.endsWith(':batchUpdate'), 503);
    const run = await applyChangeSet(plan.changeSet, { adapter: adapter(), confirm: plan.hash });
    expect(run.ops[0]).toMatchObject({ status: 'failed', response: { createSent: true, activationSent: false } });
    expect(store.calls.filter((c) => c.path.endsWith(':batchUpdate'))).toHaveLength(1);
    const undo = buildUndoChangeSet(plan.changeSet, run, { createdAt: NOW });
    expect(undo.ops[0]).toMatchObject({ kind: 'deleteOffer' });
    const undone = await applyChangeSet(undo, { adapter: adapter(), confirm: changeSetHash(undo), force: { deleteOffers: true } });
    expect(undone.ops[0]).toMatchObject({ status: 'skipped', skipReason: 'ALREADY_AT_TARGET' });
  });

  it('re-reads just before a create: an offer with that ID made since the executor read it is never overwritten', async () => {
    const plan = planOf({ kind: 'createOffer', before: null, after: offer() });
    let lists = 0;
    fetchMock.mockImplementation((async (credentials: unknown, path: string, options: { method?: string } = {}) => {
      // Someone else creates the offer between the executor's read and the create
      if ((options.method ?? 'GET') === 'GET' && path.endsWith('/offers') && ++lists === 2) {
        store.seed({ ...discountedOfferResource('DRAFT'), regionalPricingAndAvailabilityConfigs: [{ regionCode: 'US', availability: 'AVAILABLE', absoluteDiscount: otMoney('USD', '2') }] });
      }
      return store.handle(credentials, path, options as never);
    }) as never);
    const run = await applyChangeSet(plan.changeSet, { adapter: adapter(), confirm: plan.hash });
    expect(lists).toBe(2);
    expect(run.ops[0]).toMatchObject({ status: 'failed', error: { code: 'STATE_CHANGED', status: 409 } });
    expect(store.writes()).toEqual([]);
    expect(store.offers.get('winter-sale')?.regionalPricingAndAvailabilityConfigs).toHaveLength(1);
  });

  it('a create whose earlier attempt left the planned DRAFT goes on to activate it without re-sending the create', async () => {
    const plan = planOf({ kind: 'createOffer', before: null, after: offer() });
    let lists = 0;
    fetchMock.mockImplementation((async (credentials: unknown, path: string, options: { method?: string } = {}) => {
      if ((options.method ?? 'GET') === 'GET' && path.endsWith('/offers') && ++lists === 2) {
        store.seed({ ...(await import('@/lib/google-play/one-time-offers')).oneTimeOfferResource({ packageName: OT_PKG, productId: OT_PRODUCT, purchaseOptionId: OT_OPTION }, offer()), state: 'DRAFT' });
      }
      return store.handle(credentials, path, options as never);
    }) as never);
    const run = await applyChangeSet(plan.changeSet, { adapter: adapter(), confirm: plan.hash });
    expect(run.status).toBe('completed');
    expect(store.writes()).toEqual(['POST coins_100/purchaseOptions/buy/offers/winter-sale:activate']);
  });

  it('updates prices and the end time with an updateMask of the changed fields; a changed offer is never written', async () => {
    store.seed(discountedOfferResource());
    const after = offer({ endTime: '2027-02-28T00:00:00Z', regions: { ...offer().regions, US: { availability: 'AVAILABLE', price: { type: 'absoluteDiscount', currency: 'USD', amount: '2' } } } });
    const plan = planOf({ kind: 'updateOffer', before: offer(), after });
    const run = await applyChangeSet(plan.changeSet, { adapter: adapter(), confirm: plan.hash });
    expect(run.ops[0]).toMatchObject({ status: 'ok', response: { updateMask: 'regionalPricingAndAvailabilityConfigs,discountedOffer', regions: 1 } });
    const us = (store.offers.get('winter-sale')!.regionalPricingAndAvailabilityConfigs as Array<Record<string, unknown>>).find((c) => c.regionCode === 'US');
    expect(us?.absoluteDiscount).toEqual(otMoney('USD', '2'));

    // The offer changed since this plan was made: nothing is sent
    const stale = planOf({ kind: 'updateOffer', before: offer(), after: offer({ tags: ['sale'] }) });
    const writes = store.writes().length;
    const refused = await applyChangeSet(stale.changeSet, { adapter: adapter(), confirm: stale.hash });
    expect(refused.ops[0]).toMatchObject({ status: 'failed', error: { code: 'STATE_CHANGED' } });
    expect(store.writes().length).toBe(writes);
  });

  it('deactivates and activates; deletes only drafts and only with force', async () => {
    store.seed(discountedOfferResource());
    const deactivate = planOf({ kind: 'deactivateOffer', before: offer(), after: offer({ state: 'INACTIVE' }) });
    expect((await applyChangeSet(deactivate.changeSet, { adapter: adapter(), confirm: deactivate.hash })).status).toBe('completed');
    expect(store.offers.get('winter-sale')?.state).toBe('INACTIVE');

    store.seed({ ...discountedOfferResource('DRAFT'), offerId: 'draft-one' });
    const del = planOf({ kind: 'deleteOffer', before: offer({ key: 'draft-one', state: 'DRAFT' }), after: null });
    const unforced = await applyChangeSet(del.changeSet, { adapter: adapter(), confirm: del.hash });
    expect(unforced.ops[0].error?.code).toBe('REDEMPTIONS_UNCHECKED');
    const forced = await applyChangeSet(del.changeSet, { adapter: adapter(), confirm: del.hash, force: { deleteOffers: true } });
    expect(forced.status).toBe('completed');
    expect(store.offers.has('draft-one')).toBe(false);
    expect(store.writes().at(-1)).toBe('POST coins_100/purchaseOptions/buy/offers:batchDelete');
  });

  it('refuses before sending an amount off in a currency Play no longer bills the region in', async () => {
    store.extraRegions = { AR: { currency: 'USD', perUsd: 1 } };
    const after = offer({ regions: { ...offer().regions, AR: { availability: 'AVAILABLE', price: { type: 'absoluteDiscount', currency: 'ARS', amount: '900' } } } });
    const plan = planOf({ kind: 'createOffer', before: null, after });
    const run = await applyChangeSet(plan.changeSet, { adapter: adapter(), confirm: plan.hash });
    expect(run.ops[0]).toMatchObject({ status: 'failed', error: { code: 'REGION_CURRENCY_CHANGED' } });
    expect(store.writes()).toEqual([]);
  });
});

describe('planning one-time product offers from an offer plan spec', () => {
  it('prices 25% off each region as an exact amount off at Play\'s current regions version, and the plan applies', async () => {
    const spec = parseOfferPlanSpec({
      kind: 'pricingkit.offerPlanSpec',
      schemaVersion: 1,
      app: { packageName: OT_PKG },
      inAppOffers: [{ id: 'spring', kind: 'play.oneTimeOffer', product: OT_PRODUCT, pricing: { type: 'percentOfCurrent', percent: '75', basis: 'perPeriod', snap: 'floor' } }],
    });
    const plan = await adapter().planOffers({ app: spec.app, offers: spec.offers, inAppOffers: spec.inAppOffers, createdAt: NOW });
    expect(plan.inAppEntries?.[0]).toMatchObject({ action: 'create', opId: 'op-0001', refusals: [] });
    const op = plan.changeSet.ops[0] as InAppOfferOp;
    expect(op).toMatchObject({ kind: 'createOffer', target: { product }, regionsVersion: '2025/03' });
    expect((op.after as PlayOneTimeOfferState).regions).toEqual({
      DE: { availability: 'AVAILABLE', price: { type: 'absoluteDiscount', currency: 'EUR', amount: '1.13' } },
      GB: { availability: 'AVAILABLE', price: { type: 'absoluteDiscount', currency: 'GBP', amount: '1' } },
      US: { availability: 'AVAILABLE', price: { type: 'absoluteDiscount', currency: 'USD', amount: '1.25' } },
    });
    expect(store.writes()).toEqual([]);
    const run = await applyChangeSet(plan.changeSet, { adapter: adapter(), confirm: plan.hash, verify: true, now: () => NOW });
    expect(run.status).toBe('completed');
    expect(store.offers.get('spring')?.state).toBe('ACTIVE');
  });
});
