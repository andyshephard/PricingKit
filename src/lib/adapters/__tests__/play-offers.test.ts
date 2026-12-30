// PlayAdapter offers end to end against a stateful fake of the Play endpoints
// (googlePlayFetch is mocked): plan, preview, apply, idempotency, resume,
// undo, app ownership, budget, and sync for every Play pricing type.
import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('@/lib/google-play/client', () => ({ googlePlayFetch: vi.fn() }));

import { googlePlayFetch } from '@/lib/google-play/client';
import { PlayAdapter } from '../play';
import { HeaderTokenSource } from '@/lib/token-source';
import {
  applyChangeSet,
  buildChangeSet,
  buildUndoChangeSet,
  changeSetHash,
  moneyToDecimal,
  parseChangeSet,
  parseOfferRules,
  PlayOfferLifecycleError,
  type OfferSpec,
  type PlayOfferOp,
  type ProductRef,
} from '@/lib/pricing';
import { RequestBudget } from '@/lib/utils/request-budget';
import { ApiError } from '@/lib/utils/api-error';
import { endingOfferResource, FakePlayOffers, money, PKG, PRODUCT, retentionOfferResource, trialOfferResource } from './fake-play-offers';

const fetchMock = vi.mocked(googlePlayFetch);
const tokens = new HeaderTokenSource('google', 'test-access-token', 'test@example.iam.gserviceaccount.com');
const app = { packageName: PKG };
const annual: ProductRef = { platform: 'google', type: 'subscription', productId: PRODUCT, basePlanId: 'annual' };
const NOW = '2030-01-01T00:00:00.000Z';

let store: FakePlayOffers;
beforeEach(() => {
  store = new FakePlayOffers();
  fetchMock.mockReset();
  fetchMock.mockImplementation(store.handle as never);
});

const adapter = (budget?: RequestBudget) => new PlayAdapter({ tokens, packageName: PKG, budget });

/** Phase 3 criterion 1: developer-determined, 50% off for a year as one payment, tagged for RevenueCat */
const retentionSpec: OfferSpec = {
  id: 'annual-half-off',
  kind: 'play.offer',
  productRef: annual,
  mode: 'PAY_UP_FRONT',
  duration: 'P1Y',
  pricing: { type: 'play.relativeDiscount', fraction: '0.5' },
  eligibility: { type: 'play.targeting', rule: { type: 'developerDetermined' } },
  tags: ['rc-customer-center', 'rc-ignore-offer'],
  territories: 'all',
  syncWithBase: false,
};

/** Phase 3 criterion 2: a free trial only for customers who never had any subscription */
const trialSpec: OfferSpec = {
  id: 'new-customer-trial',
  kind: 'play.offer',
  productRef: annual,
  mode: 'FREE_TRIAL',
  duration: 'P1W',
  pricing: { type: 'free' },
  eligibility: { type: 'play.targeting', rule: { type: 'acquisition', scope: 'anySubscriptionInApp' } },
  territories: 'all',
  syncWithBase: false,
};

async function planCriterion() {
  return adapter().planOffers({ app, offers: [retentionSpec, trialSpec], createdAt: NOW });
}

describe('Phase 3 criterion: plan, preview and apply the two offers', () => {
  it('plans a developer-determined 50%-off year tagged for RevenueCat and a new-customer free trial', async () => {
    const plan = await planCriterion();
    expect(plan.changeSet.ops.map((op) => `${op.kind} ${(op as PlayOfferOp).target.offer.key}`)).toEqual(['createOffer annual-half-off', 'createOffer new-customer-trial']);
    const [retention, trial] = plan.changeSet.ops as PlayOfferOp[];
    expect(retention.after).toEqual({
      kind: 'play.offer',
      key: 'annual-half-off',
      state: 'ACTIVE',
      phases: [{ duration: 'P1Y', recurrenceCount: 1, regions: { GB: { type: 'relativeDiscount', fraction: '0.5' }, JP: { type: 'relativeDiscount', fraction: '0.5' }, US: { type: 'relativeDiscount', fraction: '0.5' } } }],
      targeting: { type: 'developerDetermined' },
      tags: ['rc-customer-center', 'rc-ignore-offer'],
      regions: { GB: { newSubscriberAvailability: true }, JP: { newSubscriberAvailability: true }, US: { newSubscriberAvailability: true } },
    });
    expect(retention.regionsVersion).toBe('2025/03');
    expect(trial.after!.targeting).toEqual({ type: 'acquisition', scope: 'anySubscriptionInApp' });
    expect(trial.after!.phases[0]).toMatchObject({ duration: 'P1W', recurrenceCount: 1, regions: { US: { type: 'free' } } });
    // The plan file round-trips and its hash is what apply confirms
    expect(parseChangeSet(JSON.parse(JSON.stringify(plan.changeSet)))).toEqual(plan.changeSet);
    expect(plan.hash).toBe(changeSetHash(plan.changeSet));
    // Planning only reads (convertRegionPrices is read-only)
    expect(store.writes()).toEqual([]);
  });

  it("previews each offer's eligibility, phases and tags, and per region the base price, offer price and discount", async () => {
    const plan = await planCriterion();
    const [retention, trial] = plan.entries;
    expect(retention.play).toMatchObject({
      offerId: 'annual-half-off',
      state: 'ACTIVE',
      eligibility: expect.stringMatching(/^Developer-determined/),
      phases: ['P1Y x1: 50% off'],
      tags: ['rc-customer-center', 'rc-ignore-offer'],
    });
    expect(retention.play!.rows.find((r) => r.region === 'US')).toMatchObject({ basePrice: '59.99', proratedBase: '59.99', offerPrice: '30', estimated: true, discount: '29.99', discountPercent: '49.99' });
    expect(retention.play!.rows.find((r) => r.region === 'JP')).toMatchObject({ basePrice: '9800', offerPrice: '4900', discount: '4900', discountPercent: '50' });
    expect(trial.play).toMatchObject({ eligibility: 'New customer acquisition: never had any subscription in the app', phases: ['P1W x1: free'], tags: [] });
    expect(trial.play!.rows.find((r) => r.region === 'GB')).toMatchObject({ basePrice: '49.99', offerPrice: '0', config: { type: 'free' } });
  });

  it('applies only with the plan hash, creates and activates both offers, and is idempotent', async () => {
    const plan = await planCriterion();
    await expect(applyChangeSet(plan.changeSet, { adapter: adapter(), confirm: 'wrong' })).rejects.toThrow(/confirmation doesn't match/);
    expect(store.writes()).toEqual([]);

    const run = await applyChangeSet(plan.changeSet, { adapter: adapter(), confirm: plan.hash, verify: true, concurrency: 1, now: () => NOW });
    expect(run.status).toBe('completed');
    expect(run.ops.every((r) => r.status === 'ok' && r.verified)).toBe(true);
    expect(store.writes()).toEqual([
      `POST ${PRODUCT}/basePlans/annual/offers`,
      `POST ${PRODUCT}/basePlans/annual/offers/annual-half-off:activate`,
      `POST ${PRODUCT}/basePlans/annual/offers`,
      `POST ${PRODUCT}/basePlans/annual/offers/new-customer-trial:activate`,
    ]);
    const create = store.calls.find((c) => c.method === 'POST' && c.path.endsWith('/offers'))!;
    expect(create.query).toEqual({ offerId: 'annual-half-off', 'regionsVersion.version': '2025/03' });
    expect(store.offer('annual', 'annual-half-off')).toMatchObject({ state: 'ACTIVE', offerTags: [{ tag: 'rc-customer-center' }, { tag: 'rc-ignore-offer' }] });
    expect(store.offer('annual', 'annual-half-off')).not.toHaveProperty('targeting');
    expect(store.offer('annual', 'new-customer-trial')).toMatchObject({ state: 'ACTIVE', targeting: { acquisitionRule: { scope: { anySubscriptionInApp: {} } } } });

    const writes = store.writes().length;
    const again = await applyChangeSet(plan.changeSet, { adapter: adapter(), confirm: plan.hash });
    expect(again.ops.map((r) => r.skipReason)).toEqual(['ALREADY_AT_TARGET', 'ALREADY_AT_TARGET']);
    expect(store.writes()).toHaveLength(writes);

    // Re-planning the same specs changes nothing
    const replan = await planCriterion();
    expect(replan.changeSet.ops).toEqual([]);
    expect(replan.entries.map((e) => e.action)).toEqual(['none', 'none']);
  });

  it('undoes the creates by deactivating (Play deletes only drafts)', async () => {
    const plan = await planCriterion();
    const run = await applyChangeSet(plan.changeSet, { adapter: adapter(), confirm: plan.hash });
    const undo = buildUndoChangeSet(plan.changeSet, run);
    expect(undo.ops.map((op) => op.kind)).toEqual(['deactivateOffer', 'deactivateOffer']);
    expect(undo.notReversible?.[0].reason).toMatch(/deletes only draft offers/);
    const undone = await applyChangeSet(undo, { adapter: adapter(), confirm: changeSetHash(undo) });
    expect(undone.status).toBe('completed');
    expect(store.offer('annual', 'annual-half-off')!.state).toBe('INACTIVE');
    expect(store.offer('annual', 'new-customer-trial')!.state).toBe('INACTIVE');
  });
});

describe('resume, partial writes and conflicts', () => {
  it('resumes a create whose activation failed by activating only, and undoes the draft by deleting it', async () => {
    const plan = await adapter().planOffers({ app, offers: [retentionSpec], createdAt: NOW });
    store.failNext((c) => c.path.endsWith(':activate'), 400);
    const first = await applyChangeSet(plan.changeSet, { adapter: adapter(), confirm: plan.hash });
    expect(first.status).toBe('incomplete');
    expect(first.ops[0]).toMatchObject({ status: 'failed', attempts: 1, response: { createSent: true, created: true, activationSent: true, activated: false } });
    expect(store.offer('annual', 'annual-half-off')!.state).toBe('DRAFT');

    // Undo of the partial run deletes the draft the run left (never "deactivates" an offer that isn't active)
    const undo = buildUndoChangeSet(plan.changeSet, first);
    expect(undo.ops).toMatchObject([{ kind: 'deleteOffer', before: { state: 'DRAFT' } }]);
    const unforced = await applyChangeSet(undo, { adapter: adapter(), confirm: changeSetHash(undo) });
    expect(unforced.ops[0].error?.code).toBe('REDEMPTIONS_UNCHECKED');

    const writes = store.writes().length;
    const resumed = await applyChangeSet(plan.changeSet, { adapter: adapter(), confirm: plan.hash, run: first });
    expect(resumed.status).toBe('completed');
    expect(store.writes().slice(writes)).toEqual([`POST ${PRODUCT}/basePlans/annual/offers/annual-half-off:activate`]);
    expect(store.offer('annual', 'annual-half-off')!.state).toBe('ACTIVE');
  });

  it('an activation without an answer leaves the state unknown: undo lists it instead of guessing', async () => {
    const plan = await adapter().planOffers({ app, offers: [retentionSpec], createdAt: NOW });
    store.failNext((c) => c.path.endsWith(':activate'), 503, { tookEffect: true });
    const run = await applyChangeSet(plan.changeSet, { adapter: adapter(), confirm: plan.hash });
    expect(run.ops[0]).toMatchObject({ status: 'failed', response: { activationSent: true, activated: 'unknown' } });
    // The client sent the activation once: no retry after a 5xx
    expect(store.writes().filter((w) => w.endsWith(':activate'))).toHaveLength(1);
    const undo = buildUndoChangeSet(plan.changeSet, run);
    expect(undo.ops).toEqual([]);
    expect(undo.notReversible?.[0].reason).toMatch(/may be ACTIVE or still a draft/);
    // A resume finds it active and confirms it
    const resumed = await applyChangeSet(plan.changeSet, { adapter: adapter(), confirm: plan.hash, run });
    expect(resumed.ops[0]).toMatchObject({ status: 'ok', response: { confirmedOnResume: true } });
  });

  it('keeps a create that failed in undo whatever the status (it may have applied); undo then deletes at most a draft', async () => {
    const plan = await adapter().planOffers({ app, offers: [retentionSpec], createdAt: NOW });
    // A 400 to the one create request: undo still lists a delete of the (possible) draft, which is skipped if absent
    store.failNext((c) => c.method === 'POST' && c.path.endsWith('/offers'), 400);
    const run = await applyChangeSet(plan.changeSet, { adapter: adapter(), confirm: plan.hash });
    expect(run.ops[0]).toMatchObject({ status: 'failed', response: { createSent: true, activationSent: false } });
    const undo = buildUndoChangeSet(plan.changeSet, run);
    expect(undo.ops).toMatchObject([{ kind: 'deleteOffer', before: { state: 'DRAFT' } }]);
    const undone = await applyChangeSet(undo, { adapter: adapter(), confirm: changeSetHash(undo), force: { deleteOffers: true } });
    expect(undone.ops[0]).toMatchObject({ status: 'skipped', skipReason: 'ALREADY_AT_TARGET' });
    expect(store.writes().filter((w) => w.startsWith('DELETE'))).toEqual([]);
  });

  it('treats a create that answered 409 as done only when the offer that exists is exactly the planned one', async () => {
    const plan = await adapter().planOffers({ app, offers: [retentionSpec], createdAt: NOW });
    // The first attempt took effect, the answer was lost, the retry got 409
    store.failNext((c) => c.method === 'POST' && c.path.endsWith('/offers'), 409, { tookEffect: true });
    const run = await applyChangeSet(plan.changeSet, { adapter: adapter(), confirm: plan.hash });
    expect(run.ops[0]).toMatchObject({ status: 'ok', response: { foundAfterConflict: true, activated: true } });

    // A 409 for an offer that differs is a real conflict: nothing else is sent. The offer appears after the
    // executor's read (applyOffer directly), so the POST goes out and the 409 branch decides.
    const other = new FakePlayOffers();
    fetchMock.mockImplementation(other.handle as never);
    const plan2 = await adapter().planOffers({ app, offers: [retentionSpec], createdAt: NOW });
    other.seed('annual', { ...retentionOfferResource('DRAFT'), offerTags: [] });
    await expect(adapter().applyOffer(plan2.changeSet.ops[0] as PlayOfferOp, { observed: null })).rejects.toMatchObject({ status: 409, partialResponse: { createSent: true, activationSent: false } });
    expect(other.writes().filter((w) => w.endsWith('/offers'))).toHaveLength(1);
    expect(other.writes().filter((w) => w.endsWith(':activate'))).toEqual([]);
  });

  it('a 409 counts as created only for a fresh, fully readable draft matching the plan', async () => {
    const plan = await adapter().planOffers({ app, offers: [retentionSpec], createdAt: NOW });
    const op = plan.changeSet.ops[0] as PlayOfferOp;
    // Appears after the executor's read: same content, but deactivated (or already active)
    for (const state of ['INACTIVE', 'ACTIVE']) {
      store = new FakePlayOffers();
      fetchMock.mockImplementation(store.handle as never);
      store.seed('annual', retentionOfferResource(state));
      await expect(adapter().applyOffer(op, { observed: null })).rejects.toMatchObject({ status: 409 });
      expect(store.writes().filter((w) => w.endsWith(':activate'))).toEqual([]);
      expect(store.offer('annual', 'annual-half-off')!.state).toBe(state);
    }

    // A matching draft PricingKit can't fully read (an unknown field in a region's offer-level config)
    store = new FakePlayOffers();
    fetchMock.mockImplementation(store.handle as never);
    const odd = retentionOfferResource('DRAFT');
    const configs = odd.regionalConfigs as Array<Record<string, unknown>>;
    configs[0] = { ...configs[0], somethingNew: true };
    store.seed('annual', odd);
    await expect(adapter().applyOffer(op, { observed: null })).rejects.toMatchObject({ status: 409 });
    expect(store.writes().filter((w) => w.endsWith(':activate'))).toEqual([]);
    expect(store.offer('annual', 'annual-half-off')!.state).toBe('DRAFT');
  });

  it('a create that failed after taking effect is confirmed on resume, never sent twice', async () => {
    const plan = await adapter().planOffers({ app, offers: [trialSpec], createdAt: NOW });
    store.failNext((c) => c.method === 'POST' && c.path.endsWith('/offers'), 500, { tookEffect: true });
    const first = await applyChangeSet(plan.changeSet, { adapter: adapter(), confirm: plan.hash });
    expect(first.ops[0]).toMatchObject({ status: 'failed', attempts: 1 });
    const resumed = await applyChangeSet(plan.changeSet, { adapter: adapter(), confirm: plan.hash, run: first });
    expect(resumed.status).toBe('completed');
    expect(store.writes().filter((w) => w.endsWith('/offers'))).toHaveLength(1);
    expect(store.offer('annual', 'new-customer-trial')!.state).toBe('ACTIVE');
  });

  it('refuses an op whose offer changed since planning, sending nothing', async () => {
    store.seed('annual', retentionOfferResource());
    const plan = await adapter().planOfferLifecycle({ app, product: annual, key: 'annual-half-off', action: 'deactivate', createdAt: NOW });
    (store.offer('annual', 'annual-half-off')!.offerTags as unknown[]).pop();
    const run = await applyChangeSet(plan.changeSet, { adapter: adapter(), confirm: plan.hash });
    expect(run.ops[0]).toMatchObject({ status: 'failed', error: { code: 'STATE_CHANGED' } });
    expect(store.writes()).toEqual([]);
  });
});

describe('updates, activation and deletion', () => {
  it('patches tags and eligibility of an existing offer with an updateMask of the changed fields', async () => {
    store.seed('annual', retentionOfferResource());
    // A re-price spec that leaves a tag out is refused: tags are never dropped silently
    const repriced = await adapter().planOffers({ app, offers: [{ ...retentionSpec, pricing: { type: 'play.relativeDiscount', fraction: '0.4' }, tags: ['rc-customer-center'] }], createdAt: NOW });
    expect(repriced.entries[0].refusals).toMatchObject([{ code: 'TAG_REMOVAL', message: expect.stringMatching(/rc-ignore-offer.*allowTagRemoval/) }]);
    expect(repriced.changeSet.ops).toEqual([]);

    const spec = { ...retentionSpec, tags: ['rc-customer-center'], play: { allowTagRemoval: true } };
    const plan = await adapter().planOffers({ app, offers: [spec], createdAt: NOW });
    expect(plan.changeSet.ops).toMatchObject([{ kind: 'updateOffer' }]);
    expect(plan.entries[0].warnings).toContain('removes tag rc-ignore-offer');
    expect(plan.entries[0].play).toMatchObject({
      before: { state: 'ACTIVE', tags: ['rc-customer-center', 'rc-ignore-offer'] },
      tags: ['rc-customer-center'],
      tagChanges: { added: [], removed: ['rc-ignore-offer'] },
    });
    expect(plan.entries[0].warnings.join()).toMatch(/not confirmed/);
    await applyChangeSet(plan.changeSet, { adapter: adapter(), confirm: plan.hash });
    const patch = store.calls.find((c) => c.method === 'PATCH')!;
    expect(patch.query).toEqual({ updateMask: 'offerTags', 'regionsVersion.version': '2025/03' });
    expect(store.offer('annual', 'annual-half-off')!.offerTags).toEqual([{ tag: 'rc-customer-center' }]);

    // An eligibility change is named
    const eligibility = await adapter().planOffers({
      app,
      offers: [{ ...spec, eligibility: { type: 'play.targeting', rule: { type: 'acquisition', scope: 'thisSubscription' } } }],
      createdAt: NOW,
    });
    expect(eligibility.entries[0].warnings).toContain('eligibility Developer-determined (no Play eligibility rule; the app decides who sees it) → New customer acquisition: never had this subscription');
    expect(eligibility.entries[0].play!.eligibilityChange).toBeDefined();
  });

  it('patches only prices for a price change, keeps regions the spec leaves out, and refuses changing phase terms', async () => {
    store.seed('annual', retentionOfferResource());
    const plan = await adapter().planOffers({ app, offers: [{ ...retentionSpec, pricing: { type: 'play.relativeDiscount', fraction: '0.4' }, territories: ['US'] }], createdAt: NOW });
    const op = plan.changeSet.ops[0] as PlayOfferOp;
    expect(op.kind).toBe('updateOfferPrices');
    expect(op.after!.phases[0].regions).toEqual({ GB: { type: 'relativeDiscount', fraction: '0.5' }, JP: { type: 'relativeDiscount', fraction: '0.5' }, US: { type: 'relativeDiscount', fraction: '0.4' } });
    await applyChangeSet(plan.changeSet, { adapter: adapter(), confirm: plan.hash });
    expect(store.calls.find((c) => c.method === 'PATCH')!.query).toMatchObject({ updateMask: 'phases' });

    const terms = await adapter().planOffers({ app, offers: [{ ...retentionSpec, duration: 'P6M' }], createdAt: NOW });
    expect(terms.entries[0].refusals).toMatchObject([{ code: 'TERMS_IMMUTABLE' }]);
    expect(terms.changeSet.ops).toEqual([]);
  });

  it('keeps an end date set in Play through a re-price, its undo and a deactivation (PRI-248)', async () => {
    store.seed('annual', endingOfferResource('2031-01-31T00:00:00Z'));
    const spec = { ...retentionSpec, pricing: { type: 'play.relativeDiscount' as const, fraction: '0.4' }, territories: ['US'] };
    const plan = await adapter().planOffers({ app, offers: [spec], createdAt: NOW });
    const op = plan.changeSet.ops[0] as PlayOfferOp;
    expect(op.kind).toBe('updateOfferPrices');
    expect(op.before!.endTime).toBe('2031-01-31T00:00:00Z');
    expect(op.after!.endTime).toBe('2031-01-31T00:00:00Z');
    expect(plan.entries[0].play).toMatchObject({ endTime: '2031-01-31T00:00:00Z' });
    const run = await applyChangeSet(plan.changeSet, { adapter: adapter(), confirm: plan.hash });
    expect(run.status).toBe('completed');
    const patch = store.calls.find((c) => c.method === 'PATCH')!;
    expect(patch.query).toMatchObject({ updateMask: 'phases' });
    expect(patch.query!.updateMask).not.toMatch(/Time/);
    expect(store.offer('annual', 'annual-half-off')!.endTime).toBe('2031-01-31T00:00:00Z');
    // Read back, the offer is exactly the plan's after: nothing left to do
    const again = await adapter().planOffers({ app, offers: [spec], createdAt: NOW });
    expect(again.changeSet.ops).toEqual([]);
    expect(again.entries[0].action).toBe('none');

    const undo = buildUndoChangeSet(plan.changeSet, run);
    expect(undo.ops.map((o) => o.kind)).toEqual(['updateOfferPrices']);
    const reverted = await applyChangeSet(undo, { adapter: adapter(), confirm: changeSetHash(undo) });
    expect(reverted.status).toBe('completed');
    expect(store.offer('annual', 'annual-half-off')!.endTime).toBe('2031-01-31T00:00:00Z');

    const lifecycle = await adapter().planOfferLifecycle({ app, product: annual, key: 'annual-half-off', action: 'deactivate', createdAt: NOW });
    await applyChangeSet(lifecycle.changeSet, { adapter: adapter(), confirm: lifecycle.hash });
    expect(store.offer('annual', 'annual-half-off')).toMatchObject({ state: 'INACTIVE', endTime: '2031-01-31T00:00:00Z' });
  });

  it('creates an offer with the spec\'s start and end time, and sends them', async () => {
    const plan = await adapter().planOffers({ app, offers: [{ ...retentionSpec, startTime: '2030-02-01T00:00:00Z', endTime: '2030-03-01T00:00:00Z' }], createdAt: NOW });
    expect(plan.changeSet.ops).toMatchObject([{ kind: 'createOffer', after: { startTime: '2030-02-01T00:00:00Z', endTime: '2030-03-01T00:00:00Z' } }]);
    expect(plan.entries[0].play!.timeChanges).toEqual(['startTime: none -> 2030-02-01T00:00:00Z', 'endTime: none -> 2030-03-01T00:00:00Z']);
    await applyChangeSet(plan.changeSet, { adapter: adapter(), confirm: plan.hash });
    expect(store.calls.find((c) => c.method === 'POST' && c.path.endsWith('/offers'))!.body).toMatchObject({ startTime: '2030-02-01T00:00:00Z', endTime: '2030-03-01T00:00:00Z' });
    expect(store.offer('annual', 'annual-half-off')).toMatchObject({ state: 'ACTIVE', startTime: '2030-02-01T00:00:00Z', endTime: '2030-03-01T00:00:00Z' });
    const again = await adapter().planOffers({ app, offers: [{ ...retentionSpec, startTime: '2030-02-01T00:00:00Z', endTime: '2030-03-01T00:00:00Z' }], createdAt: NOW });
    expect(again.changeSet.ops).toEqual([]);
  });

  it('changes, adds and clears times on an existing offer with updateOffer naming them in updateMask; undo restores them', async () => {
    store.seed('annual', endingOfferResource('2031-01-31T00:00:00Z'));
    // Times only: the patch names endTime and startTime, nothing else
    const spec = { ...retentionSpec, startTime: '2030-06-01T00:00:00Z', endTime: '2031-06-30T00:00:00Z' };
    const plan = await adapter().planOffers({ app, offers: [spec], createdAt: NOW });
    const op = plan.changeSet.ops[0] as PlayOfferOp;
    expect(op.kind).toBe('updateOffer');
    expect(op.before).toMatchObject({ endTime: '2031-01-31T00:00:00Z' });
    expect(op.after).toMatchObject({ startTime: '2030-06-01T00:00:00Z', endTime: '2031-06-30T00:00:00Z' });
    expect(plan.entries[0].play!.timeChanges).toEqual(['startTime: none -> 2030-06-01T00:00:00Z', 'endTime: 2031-01-31T00:00:00Z -> 2031-06-30T00:00:00Z']);
    expect(plan.entries[0].warnings.join('\n')).toMatch(/start or end time: whether Play accepts this .* is not confirmed/);
    const run = await applyChangeSet(plan.changeSet, { adapter: adapter(), confirm: plan.hash });
    expect(run.status).toBe('completed');
    const patch = store.calls.find((c) => c.method === 'PATCH')!;
    expect(patch.query).toMatchObject({ updateMask: 'startTime,endTime' });
    expect(store.offer('annual', 'annual-half-off')).toMatchObject({ startTime: '2030-06-01T00:00:00Z', endTime: '2031-06-30T00:00:00Z', offerTags: [{ tag: 'rc-customer-center' }, { tag: 'rc-ignore-offer' }] });
    expect((await adapter().planOffers({ app, offers: [spec], createdAt: NOW })).changeSet.ops).toEqual([]);

    // Undo restores the earlier end time and clears the start time the op added
    const undo = buildUndoChangeSet(plan.changeSet, run);
    expect(undo.ops).toMatchObject([{ kind: 'updateOffer' }]);
    await applyChangeSet(undo, { adapter: adapter(), confirm: changeSetHash(undo) });
    expect(store.calls.filter((c) => c.method === 'PATCH').at(-1)!.query).toMatchObject({ updateMask: 'startTime,endTime' });
    expect(store.offer('annual', 'annual-half-off')!.endTime).toBe('2031-01-31T00:00:00Z');
    expect(store.offer('annual', 'annual-half-off')).not.toHaveProperty('startTime');

    // Prices and a cleared end time in one patch
    const both = await adapter().planOffers({ app, offers: [{ ...retentionSpec, pricing: { type: 'play.relativeDiscount', fraction: '0.4' }, endTime: null }], createdAt: NOW });
    expect(both.changeSet.ops).toMatchObject([{ kind: 'updateOffer' }]);
    await applyChangeSet(both.changeSet, { adapter: adapter(), confirm: both.hash });
    expect(store.calls.filter((c) => c.method === 'PATCH').at(-1)!.query).toMatchObject({ updateMask: 'phases,endTime' });
    expect(store.offer('annual', 'annual-half-off')).not.toHaveProperty('endTime');
  });

  it('refuses an end time that has passed or is not after the start, sending nothing (INVALID_SCHEDULE)', async () => {
    const past = await adapter().planOffers({ app, offers: [{ ...retentionSpec, endTime: '2029-12-31T23:59:59Z' }], createdAt: NOW });
    expect(past.entries[0].refusals).toMatchObject([{ code: 'INVALID_SCHEDULE', message: expect.stringMatching(/already passed/) }]);
    expect(past.changeSet.ops).toEqual([]);
    store.seed('annual', endingOfferResource('2031-01-31T00:00:00Z'));
    const after = await adapter().planOffers({ app, offers: [{ ...retentionSpec, startTime: '2031-02-01T00:00:00Z' }], createdAt: NOW });
    expect(after.entries[0].refusals).toMatchObject([{ code: 'INVALID_SCHEDULE', message: expect.stringMatching(/is not after startTime/) }]);
    // An end time the offer already has may lie in the past: the plan doesn't set it
    store.seed('annual', endingOfferResource('2029-06-30T00:00:00Z'));
    const kept = await adapter().planOffers({ app, offers: [{ ...retentionSpec, pricing: { type: 'play.relativeDiscount', fraction: '0.4' } }], createdAt: NOW });
    expect(kept.entries[0].refusals).toEqual([]);
    expect(kept.changeSet.ops).toMatchObject([{ kind: 'updateOfferPrices' }]);
    expect(store.writes()).toEqual([]);
  });

  it('plans a schedule change of an existing offer as a one-op lifecycle plan', async () => {
    store.seed('annual', retentionOfferResource());
    const plan = await adapter().planOfferLifecycle({ app, product: annual, key: 'annual-half-off', action: 'schedule', endTime: '2030-06-30T00:00:00Z', createdAt: NOW });
    expect(plan.changeSet.ops).toMatchObject([{ kind: 'updateOffer', regionsVersion: '2025/03', after: { endTime: '2030-06-30T00:00:00Z', state: 'ACTIVE' } }]);
    expect(plan.changeSet.warnings!.map((w) => w.message)).toContain('endTime: none -> 2030-06-30T00:00:00Z');
    expect(store.writes()).toEqual([]);
    const run = await applyChangeSet(plan.changeSet, { adapter: adapter(), confirm: plan.hash });
    expect(run.status).toBe('completed');
    expect(store.calls.find((c) => c.method === 'PATCH')!.query).toMatchObject({ updateMask: 'endTime' });
    expect(store.offer('annual', 'annual-half-off')!.endTime).toBe('2030-06-30T00:00:00Z');
    // Re-applying is a no-op; clearing it again is the next schedule
    expect((await applyChangeSet(plan.changeSet, { adapter: adapter(), confirm: plan.hash })).ops[0].status).toBe('skipped');
    const clear = await adapter().planOfferLifecycle({ app, product: annual, key: 'annual-half-off', action: 'schedule', endTime: null, createdAt: NOW });
    expect(clear.changeSet.ops[0]).toMatchObject({ kind: 'updateOffer', before: { endTime: '2030-06-30T00:00:00Z' } });
    expect((clear.changeSet.ops[0] as PlayOfferOp).after).not.toHaveProperty('endTime');

    const refused = (input: Record<string, unknown>) => adapter().planOfferLifecycle({ app, product: annual, key: 'annual-half-off', action: 'schedule', createdAt: NOW, ...input });
    await expect(refused({ endTime: '2030-06-30T00:00:00Z' })).rejects.toThrow(/already has these start and end times/);
    await expect(refused({ endTime: '2029-06-30T00:00:00Z' })).rejects.toThrow(/already passed/);
    await expect(refused({ startTime: '2030-07-01T00:00:00Z' })).rejects.toThrow(/not after startTime/);
    await expect(refused({})).rejects.toThrow(/Give a start time, an end time, or both/);
  });

  it('activates a matching draft, and deletes only drafts, with force', async () => {
    store.seed('annual', retentionOfferResource('DRAFT'));
    const activate = await adapter().planOffers({ app, offers: [retentionSpec], createdAt: NOW });
    expect(activate.changeSet.ops).toMatchObject([{ kind: 'activateOffer' }]);
    expect(activate.entries[0].action).toBe('activate');

    const del = await adapter().planOfferLifecycle({ app, product: annual, key: 'annual-half-off', action: 'delete', createdAt: NOW });
    const unforced = await applyChangeSet(del.changeSet, { adapter: adapter(), confirm: del.hash });
    expect(unforced.ops[0]).toMatchObject({ status: 'failed', error: { code: 'REDEMPTIONS_UNCHECKED', message: expect.stringMatching(/irreversible/) } });
    expect(store.writes()).toEqual([]);
    const forced = await applyChangeSet(del.changeSet, { adapter: adapter(), confirm: del.hash, force: { deleteOffers: true } });
    expect(forced.status).toBe('completed');
    expect(store.offer('annual', 'annual-half-off')).toBeUndefined();
    // Undo re-creates the draft under the same ID
    const undo = buildUndoChangeSet(del.changeSet, forced);
    expect(undo.ops).toMatchObject([{ kind: 'createOffer', after: { state: 'DRAFT' }, regionsVersion: '2025/03' }]);
    await applyChangeSet(undo, { adapter: adapter(), confirm: changeSetHash(undo) });
    expect(store.offer('annual', 'annual-half-off')!.state).toBe('DRAFT');

    store.seed('annual', trialOfferResource('ACTIVE'));
    await expect(adapter().planOfferLifecycle({ app, product: annual, key: 'new-customer-trial', action: 'delete' })).rejects.toThrow(PlayOfferLifecycleError);
  });
});

describe('app ownership', () => {
  it('refuses a plan for another package before reading anything', async () => {
    const plan = await planCriterion();
    const calls = store.calls.length;
    const other = new PlayAdapter({ tokens, packageName: 'com.example.other' });
    await expect(applyChangeSet(plan.changeSet, { adapter: other, confirm: plan.hash })).rejects.toMatchObject({ code: 'APP_MISMATCH', status: 409 });
    expect(store.calls.length).toBe(calls);
    await expect(other.planOffers({ app, offers: [retentionSpec] })).rejects.toMatchObject({ code: 'APP_MISMATCH' });
    await expect(other.planOfferSync({ rules: parseOfferRules({ kind: 'pricingkit.offerRules', schemaVersion: 1, app, offers: [{ product: annual, kind: 'play.offer', key: 'x', pricing: { type: 'play.relativeDiscount', fraction: '0.5' }, syncWithBase: true }] }) })).rejects.toMatchObject({ code: 'APP_MISMATCH' });
  });

  it("fails ops on a base plan that isn't in the app, sending nothing", async () => {
    const plan = await planCriterion();
    const changeSet = structuredClone(plan.changeSet);
    const missing: ProductRef = { platform: 'google', type: 'subscription', productId: PRODUCT, basePlanId: 'quarterly' };
    for (const op of changeSet.ops as PlayOfferOp[]) {
      op.target.product = missing;
    }
    const { computePlayOfferIdempotencyKey } = await import('@/lib/pricing');
    for (const op of changeSet.ops as PlayOfferOp[]) op.idempotencyKey = computePlayOfferIdempotencyKey(op);
    const run = await applyChangeSet(changeSet, { adapter: adapter(), confirm: changeSetHash(changeSet) });
    expect(run.ops.every((r) => r.status === 'failed' && r.error?.message.match(/not found/))).toBe(true);
    expect(store.writes()).toEqual([]);
  });

  it('refuses offers on a base plan that does not renew automatically', async () => {
    const prepaid: ProductRef = { platform: 'google', type: 'subscription', productId: PRODUCT, basePlanId: 'prepaid' };
    await expect(adapter().planOffers({ app, offers: [{ ...retentionSpec, productRef: prepaid }] })).rejects.toMatchObject({ code: 'UNSUPPORTED_OPERATION' });
  });
});

describe('budget', () => {
  it('charges every read and write to the budget', async () => {
    const budget = new RequestBudget({ limit: 100 });
    const a = adapter(budget);
    const plan = await a.planOffers({ app, offers: [retentionSpec, trialSpec], createdAt: NOW });
    await applyChangeSet(plan.changeSet, { adapter: a, budget, confirm: plan.hash });
    expect(budget.used).toBe(store.calls.length);
    expect(store.calls.length).toBeGreaterThan(6);
  });

  it('stops before an op the budget cannot finish and leaves it pending for a resume', async () => {
    const plan = await planCriterion();
    // Ownership check, offers read, then a create needs 3 (POST, a possible re-read, activate): only 4 left after the reads
    const budget = new RequestBudget({ limit: 6 });
    const run = await applyChangeSet(plan.changeSet, { adapter: adapter(budget), budget, confirm: plan.hash });
    expect(run.status).toBe('incomplete');
    expect(run.stoppedReason).toBe('BUDGET_EXCEEDED');
    expect(run.ops.map((r) => r.status)).toEqual(['ok', 'pending']);
    const resumed = await applyChangeSet(plan.changeSet, { adapter: adapter(), confirm: plan.hash, run });
    expect(resumed.status).toBe('completed');
  });
});

// ---------------------------------------------------------------------------
// Sync

function rules(offers: unknown[]) {
  return parseOfferRules({ kind: 'pricingkit.offerRules', schemaVersion: 1, app, offers });
}

/** An offer whose one phase has a fixed price per region (what percentOfCurrent writes) */
function pricedOffer(offerId: string, prices: Record<string, [string, string]>, kind: 'price' | 'absoluteDiscount' = 'price') {
  const regions = Object.keys(prices).sort();
  return {
    offerId,
    state: 'ACTIVE',
    phases: [{ duration: 'P1Y', recurrenceCount: 1, regionalConfigs: regions.map((r) => ({ regionCode: r, [kind]: money(prices[r][0], prices[r][1]) })) }],
    regionalConfigs: regions.map((r) => ({ regionCode: r, newSubscriberAvailability: true })),
  };
}

describe('sync for each Play pricing type', () => {
  it('relative discount: nothing to do before or after a base change, listed as following base automatically', async () => {
    store.seed('annual', retentionOfferResource());
    const r = rules([{ product: annual, kind: 'play.offer', key: 'annual-half-off', pricing: { type: 'play.relativeDiscount', fraction: '0.5' }, syncWithBase: true }]);
    store.setBasePrice('annual', 'US', '69.99');
    const sync = await adapter().planOfferSync({ rules: r, createdAt: NOW });
    expect(sync.entries[0].action).toBe('followsBase');
    expect(sync.changeSet.ops).toEqual([]);
    // A different fraction in the store: sync puts the rule's back
    const r40 = rules([{ product: annual, kind: 'play.offer', key: 'annual-half-off', pricing: { type: 'play.relativeDiscount', fraction: '0.4' }, syncWithBase: true }]);
    expect((await adapter().planOfferSync({ rules: r40, createdAt: NOW })).changeSet.ops).toMatchObject([{ kind: 'updateOfferPrices' }]);
  });

  it('percent of current: in step until the base price changes, then sync re-prices it with Play prices', async () => {
    store.seed('annual', pricedOffer('annual-half-price', { US: ['USD', '29.99'], GB: ['GBP', '24.99'], JP: ['JPY', '4900'] }));
    const r = rules([{ product: annual, kind: 'play.offer', key: 'annual-half-price', pricing: { type: 'percentOfCurrent', percent: '50', snap: 'nearest' }, syncWithBase: true }]);
    expect((await adapter().planOfferSync({ rules: r, createdAt: NOW })).changeSet.ops).toEqual([]);

    store.setBasePrice('annual', 'US', '69.99');
    const sync = await adapter().planOfferSync({ rules: r, createdAt: NOW });
    const op = sync.changeSet.ops[0] as PlayOfferOp;
    expect(op).toMatchObject({ kind: 'updateOfferPrices', regionsVersion: '2025/03' });
    expect(op.after!.phases[0].regions.US).toEqual({ type: 'price', currency: 'USD', amount: '34.99' });
    expect(sync.entries[0].play?.changes.map((c) => c.region)).toEqual(['US']);
    await applyChangeSet(sync.changeSet, { adapter: adapter(), confirm: sync.hash });
    expect((await adapter().planOfferSync({ rules: r, createdAt: NOW })).changeSet.ops).toEqual([]);
  });

  it('percent of current with a base-price plan: offers are derived against the planned prices and wait for them', async () => {
    store.seed('annual', pricedOffer('annual-half-price', { US: ['USD', '29.99'], GB: ['GBP', '24.99'], JP: ['JPY', '4900'] }));
    const r = rules([{ product: annual, kind: 'play.offer', key: 'annual-half-price', pricing: { type: 'percentOfCurrent', percent: '50', snap: 'nearest' }, syncWithBase: true }]);
    const a = adapter();
    const state = await a.fetchState(annual);
    const base = buildChangeSet({ app, products: [{ state, targets: { US: { currency: 'USD', amount: '69.99' } } }], createdAt: NOW });
    const sync = await a.planOfferSync({ rules: r, base, states: [state], createdAt: NOW });
    expect(sync.changeSet.ops.map((op) => op.kind)).toEqual(['setPrice', 'updateOfferPrices']);
    expect(sync.changeSet.ops[1]).toMatchObject({ dependsOn: ['op-0001'], after: { phases: [{ regions: { US: { amount: '34.99' } } }] } });
    expect(sync.entries[0].pricedAgainst).toBe('planTargets');
    // Applied together: base price first, then the offer
    const run = await applyChangeSet(sync.changeSet, { adapter: a, confirm: sync.hash });
    expect(run.status).toBe('completed');
    expect(store.writes()).toEqual([`PATCH ${PRODUCT}`, `PATCH ${PRODUCT}/basePlans/annual/offers/annual-half-price`]);
  });

  it('fixed prices: re-written by sync when they differ from the rule, and priced below the base when no longer below it', async () => {
    store.seed('annual', pricedOffer('annual-fixed', { US: ['USD', '39.99'], GB: ['GBP', '29.99'] }));
    const fixed = (gb: string) =>
      rules([{ product: annual, kind: 'play.offer', key: 'annual-fixed', pricing: { type: 'fixed', prices: { US: '39.99', GB: gb } }, syncWithBase: true }]);
    expect((await adapter().planOfferSync({ rules: fixed('29.99'), createdAt: NOW })).entries[0].action).toBe('none');
    const sync = await adapter().planOfferSync({ rules: fixed('27.99'), createdAt: NOW });
    expect((sync.changeSet.ops[0] as PlayOfferOp).after!.phases[0].regions.GB).toEqual({ type: 'price', currency: 'GBP', amount: '27.99' });
    // The base drops below the fixed price: that region takes the highest Play price below the base, with a warning (PRI-227)
    store.setBasePrice('annual', 'US', '35.99');
    const lowered = await adapter().planOfferSync({ rules: fixed('29.99'), createdAt: NOW });
    expect(lowered.changeSet.skipped ?? []).toEqual([]);
    expect((lowered.changeSet.ops[0] as PlayOfferOp).after!.phases[0].regions.US).toEqual({ type: 'price', currency: 'USD', amount: '35.98' });
    expect(lowered.entries[0].warnings).toEqual(expect.arrayContaining([expect.stringMatching(/^US: 39\.99 USD is not below the base price over the phase \(35\.99 USD\); used 35\.98 USD/)]));
  });

  it('absolute discount: keeps the amount off across base changes, re-written when the amount differs', async () => {
    store.seed('annual', pricedOffer('annual-ten-off', { US: ['USD', '10'] }, 'absoluteDiscount'));
    const r = (amount: string) =>
      rules([{ product: annual, kind: 'play.offer', key: 'annual-ten-off', pricing: { type: 'play.absoluteDiscount', amounts: { US: amount } }, territories: ['US'], syncWithBase: true }]);
    store.setBasePrice('annual', 'US', '69.99');
    expect((await adapter().planOfferSync({ rules: r('10'), createdAt: NOW })).entries[0].action).toBe('none');
    const sync = await adapter().planOfferSync({ rules: r('15'), createdAt: NOW });
    expect((sync.changeSet.ops[0] as PlayOfferOp).after!.phases[0].regions.US).toEqual({ type: 'absoluteDiscount', currency: 'USD', amount: '15' });
  });

  it('reports missing offers, free trials and offers it cannot read, and never plans from a guess', async () => {
    store.seed('annual', trialOfferResource());
    store.seed('annual', { ...retentionOfferResource(), offerId: 'odd', somethingNew: 1 });
    const r = rules([
      { product: annual, kind: 'play.offer', key: 'nope', pricing: { type: 'play.relativeDiscount', fraction: '0.5' }, syncWithBase: true },
      { product: annual, kind: 'play.offer', key: 'new-customer-trial', pricing: { type: 'play.relativeDiscount', fraction: '0.5' }, syncWithBase: true },
      { product: annual, kind: 'play.offer', key: 'odd', pricing: { type: 'play.relativeDiscount', fraction: '0.5' }, syncWithBase: true },
    ]);
    const sync = await adapter().planOfferSync({ rules: r, createdAt: NOW });
    expect(sync.manualActions.map((m) => m.code)).toEqual(['OFFER_NOT_FOUND', 'RULE_NOT_APPLICABLE', 'OFFER_UNREADABLE']);
    expect(sync.manualActions[1].message).toMatch(/free trial/);
    expect(sync.changeSet.ops).toEqual([]);
  });
});

// GitHub #14 / PRI-51: Play moved AR from ARS to USD. The base plan (and an
// existing offer) still price AR in ARS; Play refuses the whole offer if AR
// is sent in ARS at the current regions version.
describe('a region Play moved to a new billing currency (AR ARS -> USD)', () => {
  beforeEach(() => {
    store.extraRegions = { AR: { currency: 'USD', perUsd: 1 } };
    store.addBaseRegion('annual', 'AR', 'ARS', '49999');
  });

  const fixedSpec = (prices: Record<string, string>, territories: OfferSpec['territories'] = 'all'): OfferSpec => ({
    id: 'annual-fixed',
    kind: 'play.offer',
    productRef: annual,
    mode: 'PAY_UP_FRONT',
    duration: 'P1Y',
    pricing: { type: 'fixed', prices },
    eligibility: { type: 'play.targeting', rule: { type: 'developerDetermined' } },
    territories,
    syncWithBase: false,
  });

  it.each([
    ['fixed', { type: 'fixed', prices: { US: '29.99', AR: '24999' } }],
    ['play.absoluteDiscount', { type: 'play.absoluteDiscount', amounts: { US: '10', AR: '10000' } }],
    ['percentOfCurrent', { type: 'percentOfCurrent', percent: '50', snap: 'nearest' }],
  ] as const)('%s: a create prices AR in USD from the base price converted at the built-in rate, with a warning, and Play accepts it', async (_name, pricing) => {
    const spec: OfferSpec = { ...fixedSpec({}), pricing: pricing as OfferSpec['pricing'] };
    const plan = await adapter().planOffers({ app, offers: [spec], createdAt: NOW });
    const op = plan.changeSet.ops[0] as PlayOfferOp;
    expect(op.kind).toBe('createOffer');
    const ar = op.after!.phases[0].regions.AR;
    expect(ar).toMatchObject({ currency: 'USD' });
    expect((plan.changeSet.skipped ?? []).filter((s) => s.territory === 'AR')).toEqual([]);
    expect(plan.entries[0].warnings.join('\n')).toMatch(/AR: AR: billing now in USD \(was ARS 49999\): converted ARS 49999 to USD 34\.\d+ at 1 USD = 1456\.1\d* ARS \(built-in fallback rates of \d{4}-\d{2}-\d{2}\)/);
    const run = await applyChangeSet(plan.changeSet, { adapter: adapter(), confirm: plan.hash });
    expect(run.status).toBe('completed');
  });

  it('a rule amount for a moved region is read in the old currency and converted (fixed: ARS 24999 -> USD 17.17)', async () => {
    const plan = await adapter().planOffers({ app, offers: [fixedSpec({ US: '29.99', AR: '24999' })], createdAt: NOW });
    const op = plan.changeSet.ops[0] as PlayOfferOp;
    expect(op.after!.phases[0].regions.AR).toEqual({ type: 'price', currency: 'USD', amount: '17.17' });
    expect(plan.entries[0].warnings.join('\n')).toMatch(/the rule's price converted ARS 24999 to USD 17\.168\d* at 1 USD = 1456\.1\d* ARS .*rounded to USD 17\.17/);
  });


  it('relative discounts carry no currency: AR stays in the create, with a warning naming it', async () => {
    const plan = await adapter().planOffers({ app, offers: [retentionSpec], createdAt: NOW });
    expect(Object.keys((plan.changeSet.ops[0] as PlayOfferOp).after!.regions)).toContain('AR');
    expect(plan.entries[0].warnings.join('\n')).toMatch(/AR: billing now in USD \(was ARS 49999\)/);
  });

  it('refuses a spec update that would send an existing offer region back in its old currency, naming it', async () => {
    store.seed('annual', pricedOffer('annual-fixed', { US: ['USD', '39.99'], AR: ['ARS', '24999'] }));
    const plan = await adapter().planOffers({ app, offers: [fixedSpec({ US: '29.99' })], createdAt: NOW });
    expect(plan.changeSet.ops).toEqual([]);
    expect(plan.entries[0].refusals).toMatchObject([
      { code: 'REGION_CURRENCY_CHANGED', message: expect.stringMatching(/AR: billing now in USD \(the offer has ARS 24999 in phase 1\).*Include AR in this spec's territories/) },
    ]);
  });

  it('plans a times-only change of an offer keeping AR in its old currency: updateMask endTime only, AR untouched (PRI-252)', async () => {
    store.seed('annual', pricedOffer('annual-fixed', { US: ['USD', '29.99'], AR: ['ARS', '24999'] }));
    const plan = await adapter().planOffers({ app, offers: [{ ...fixedSpec({ US: '29.99' }, ['US']), endTime: '2031-06-30T00:00:00Z' }], createdAt: NOW });
    expect(plan.entries[0].refusals).toEqual([]);
    const op = plan.changeSet.ops[0] as PlayOfferOp;
    expect(op.kind).toBe('updateOffer');
    expect(op.after!.phases[0].regions.AR).toEqual({ type: 'price', currency: 'ARS', amount: '24999' });
    expect(plan.entries[0].warnings.join('\n')).toMatch(/AR: billing now in USD \(the offer has ARS 24999 in phase 1\)/);
    const run = await applyChangeSet(plan.changeSet, { adapter: adapter(), confirm: plan.hash });
    expect(run.status).toBe('completed');
    const patches = store.calls.filter((c) => c.method === 'PATCH');
    expect(patches).toHaveLength(1);
    expect(patches[0].query).toMatchObject({ updateMask: 'endTime' });
    expect(store.offer('annual', 'annual-fixed')).toMatchObject({ endTime: '2031-06-30T00:00:00Z' });
    // A price change alongside still refuses: that patch sends AR's ARS price back
    const priced = await adapter().planOffers({ app, offers: [{ ...fixedSpec({ US: '24.99' }, ['US']), endTime: '2031-07-31T00:00:00Z' }], createdAt: NOW });
    expect(priced.entries[0].refusals).toMatchObject([{ code: 'REGION_CURRENCY_CHANGED' }]);
  });

  it('a spec update goes through once the base plan bills AR in USD and the spec prices AR', async () => {
    store.seed('annual', pricedOffer('annual-fixed', { US: ['USD', '39.99'], AR: ['ARS', '24999'] }));
    // The base plan was re-priced in USD (PRI-14), the offer still has ARS
    const plan0 = (store.subscription.basePlans as Array<{ basePlanId: string; regionalConfigs: Array<{ regionCode: string; price: unknown }> }>).find((bp) => bp.basePlanId === 'annual')!;
    plan0.regionalConfigs.find((c) => c.regionCode === 'AR')!.price = money('USD', '49.99');
    const plan = await adapter().planOffers({ app, offers: [fixedSpec({ US: '29.99', AR: '24.99' })], createdAt: NOW });
    const op = plan.changeSet.ops[0] as PlayOfferOp;
    expect(op.after!.phases[0].regions.AR).toEqual({ type: 'price', currency: 'USD', amount: '24.99' });
    const run = await applyChangeSet(plan.changeSet, { adapter: adapter(), confirm: plan.hash });
    expect(run.status).toBe('completed');
    // Undo can't send ARS back: AR keeps its USD price (named), US goes back to 39.99
    const undo = buildUndoChangeSet(plan.changeSet, run);
    expect(undo.ops).toHaveLength(1);
    expect((undo.ops[0] as PlayOfferOp).after!.phases[0].regions).toEqual({
      AR: { type: 'price', currency: 'USD', amount: '24.99' },
      US: { type: 'price', currency: 'USD', amount: '39.99' },
    });
    expect(JSON.stringify(undo.notReversible)).toMatch(/AR keeps its new price.*old-currency price/);
    const undone = await applyChangeSet(undo, { adapter: adapter(), confirm: changeSetHash(undo) });
    expect(undone.status).toBe('completed');
    expect(store.offer('annual', 'annual-fixed')!.phases).toMatchObject([{ regionalConfigs: expect.arrayContaining([{ regionCode: 'US', price: money('USD', '39.99') }]) }]);
  });

  it('undo of an update that only moved a region to its new currency is not reversible', async () => {
    store.seed('annual', pricedOffer('annual-fixed', { US: ['USD', '29.99'], AR: ['ARS', '24999'] }));
    const plan0 = (store.subscription.basePlans as Array<{ basePlanId: string; regionalConfigs: Array<{ regionCode: string; price: unknown }> }>).find((bp) => bp.basePlanId === 'annual')!;
    plan0.regionalConfigs.find((c) => c.regionCode === 'AR')!.price = money('USD', '49.99');
    const plan = await adapter().planOffers({ app, offers: [fixedSpec({ US: '29.99', AR: '24.99' })], createdAt: NOW });
    const run = await applyChangeSet(plan.changeSet, { adapter: adapter(), confirm: plan.hash });
    const undo = buildUndoChangeSet(plan.changeSet, run);
    expect(undo.ops).toEqual([]);
    expect(JSON.stringify(undo.notReversible)).toMatch(/AR keeps its new price.*Nothing else to undo/);
  });

  it('undo of a price -> relative discount move keeps AR (no currency to send back) and restores US', async () => {
    store.seed('annual', pricedOffer('annual-fixed', { US: ['USD', '39.99'], AR: ['ARS', '24999'] }));
    const spec: OfferSpec = { ...fixedSpec({}), pricing: { type: 'play.relativeDiscount', fraction: '0.5' } as OfferSpec['pricing'] };
    const plan = await adapter().planOffers({ app, offers: [spec], createdAt: NOW });
    const run = await applyChangeSet(plan.changeSet, { adapter: adapter(), confirm: plan.hash });
    expect(run.status).toBe('completed');
    expect(run.ops[0].response).toMatchObject({ oldCurrencyRegions: ['AR'] });
    const undo = buildUndoChangeSet(plan.changeSet, run);
    expect(undo.ops).toHaveLength(1);
    expect((undo.ops[0] as PlayOfferOp).after!.phases[0].regions).toEqual({
      AR: { type: 'relativeDiscount', fraction: '0.5' },
      US: { type: 'price', currency: 'USD', amount: '39.99' },
    });
    expect(JSON.stringify(undo.notReversible)).toMatch(/AR keeps its new price.*old-currency price/);
    const undone = await applyChangeSet(undo, { adapter: adapter(), confirm: changeSetHash(undo) });
    expect(undone.status).toBe('completed');
    expect(store.offer('annual', 'annual-fixed')!.phases).toMatchObject([
      { regionalConfigs: expect.arrayContaining([{ regionCode: 'US', price: money('USD', '39.99') }, { regionCode: 'AR', relativeDiscount: 0.5 }]) },
    ]);
  });

  it('a price -> relative discount move that took effect and then errored still records AR for undo', async () => {
    store.seed('annual', pricedOffer('annual-fixed', { US: ['USD', '39.99'], AR: ['ARS', '24999'] }));
    const spec: OfferSpec = { ...fixedSpec({}), pricing: { type: 'play.relativeDiscount', fraction: '0.5' } as OfferSpec['pricing'] };
    const plan = await adapter().planOffers({ app, offers: [spec], createdAt: NOW });
    store.failNext((c) => c.method === 'PATCH', 503, { tookEffect: true });
    const run = await applyChangeSet(plan.changeSet, { adapter: adapter(), confirm: plan.hash });
    expect(run.ops[0]).toMatchObject({ status: 'failed', response: { oldCurrencyRegions: ['AR'] } });
    const undo = buildUndoChangeSet(plan.changeSet, run);
    expect((undo.ops[0] as PlayOfferOp).after!.phases[0].regions.AR).toEqual({ type: 'relativeDiscount', fraction: '0.5' });
    const undone = await applyChangeSet(undo, { adapter: adapter(), confirm: changeSetHash(undo) });
    expect(undone.status).toBe('completed');
  });

  it('undo of a price -> relative discount move restores every region when Play still bills them in their old currency', async () => {
    store.extraRegions = { AR: { currency: 'ARS', perUsd: 1000 } };
    store.seed('annual', pricedOffer('annual-fixed', { US: ['USD', '39.99'], AR: ['ARS', '24999'] }));
    const spec: OfferSpec = { ...fixedSpec({}), pricing: { type: 'play.relativeDiscount', fraction: '0.5' } as OfferSpec['pricing'] };
    const plan = await adapter().planOffers({ app, offers: [spec], createdAt: NOW });
    const run = await applyChangeSet(plan.changeSet, { adapter: adapter(), confirm: plan.hash });
    expect(run.ops[0].response).toMatchObject({ oldCurrencyRegions: [] });
    const undo = buildUndoChangeSet(plan.changeSet, run);
    expect((undo.ops[0] as PlayOfferOp).after!.phases[0].regions).toEqual({
      AR: { type: 'price', currency: 'ARS', amount: '24999' },
      US: { type: 'price', currency: 'USD', amount: '39.99' },
    });
    expect(JSON.stringify(undo.notReversible ?? [])).not.toMatch(/keeps its new price/);
  });

  it("a write the client retried and Play then refused for its currency keeps the attempt count, so undo still covers it", async () => {
    store.seed('annual', pricedOffer('annual-fixed', { US: ['USD', '39.99'], AR: ['ARS', '24999'] }));
    store.extraRegions = { AR: { currency: 'ARS', perUsd: 1000 } };
    const plan = await adapter().planOffers({ app, offers: [fixedSpec({ US: '29.99' })], createdAt: NOW });
    expect(plan.changeSet.ops).toMatchObject([{ kind: 'updateOfferPrices', regionsVersion: '2025/03' }]);
    // Play moves AR to USD under a new regions version (the op's version is no longer current, so only Play judges it)
    store.extraRegions = { AR: { currency: 'USD', perUsd: 1 } };
    store.regionsVersion = '2025/04';
    // googlePlayFetch retried the PATCH (a 5xx first), then Play refused it
    fetchMock.mockImplementation((async (...args: Parameters<typeof store.handle>) => {
      try {
        return await store.handle(...args);
      } catch (error) {
        throw Object.assign(error as object, { attempts: 2 });
      }
    }) as never);
    const run = await applyChangeSet(plan.changeSet, { adapter: adapter(), confirm: plan.hash });
    expect(run.ops[0]).toMatchObject({ status: 'failed', error: { code: 'REGION_CURRENCY_CHANGED', clientAttempts: 2 } });
    // Not counted as refused: it may have taken effect, so undo keeps its revert
    expect(buildUndoChangeSet(plan.changeSet, run).ops).toHaveLength(1);
  });

  it('sync: an offer still priced in ARS for AR is re-priced in USD, converted at the built-in rate, with a warning', async () => {
    store.seed('annual', pricedOffer('annual-fixed', { US: ['USD', '39.99'], AR: ['ARS', '24999'] }));
    const r = rules([{ product: annual, kind: 'play.offer', key: 'annual-fixed', pricing: { type: 'fixed', prices: { US: '29.99', AR: '24999' } }, syncWithBase: true }]);
    const sync = await adapter().planOfferSync({ rules: r, createdAt: NOW });
    expect(sync.manualActions).toEqual([]);
    expect((sync.changeSet.ops[0] as PlayOfferOp).after!.phases[0].regions.AR).toEqual({ type: 'price', currency: 'USD', amount: '17.17' });
    expect(sync.entries[0].warnings.join('\n')).toMatch(/AR: billing now in USD \(was ARS 49999\).*1 USD = 1456\.1\d* ARS/);
    const run = await applyChangeSet(sync.changeSet, { adapter: adapter(), confirm: changeSetHash(sync.changeSet) });
    expect(run.status).toBe('completed');
  });

  it('sync: AR outside the rule\'s territories still priced in ARS becomes a manual action, not a doomed patch', async () => {
    store.seed('annual', pricedOffer('annual-fixed', { US: ['USD', '39.99'], AR: ['ARS', '24999'] }));
    const r = rules([{ product: annual, kind: 'play.offer', key: 'annual-fixed', pricing: { type: 'fixed', prices: { US: '29.99', AR: '24999' } }, territories: ['US'], syncWithBase: true }]);
    const sync = await adapter().planOfferSync({ rules: r, createdAt: NOW });
    expect(sync.changeSet.ops).toEqual([]);
    expect(sync.manualActions).toMatchObject([{ code: 'REGION_CURRENCY_CHANGED', territories: ['AR'], message: expect.stringMatching(/AR: billing now in USD \(the offer has ARS 24999 in phase 1\)/) }]);
    expect(parseChangeSet(JSON.parse(JSON.stringify(sync.changeSet))).manualActions).toHaveLength(1);
  });

  it('sync with a base plan that prices AR in USD: the offer is derived in USD and waits for it', async () => {
    store.seed('annual', pricedOffer('annual-half-price', { US: ['USD', '29.99'], AR: ['ARS', '24999'] }));
    const r = rules([{ product: annual, kind: 'play.offer', key: 'annual-half-price', pricing: { type: 'percentOfCurrent', percent: '50', snap: 'nearest' }, syncWithBase: true }]);
    const a = adapter();
    const state = await a.fetchState(annual);
    const base = buildChangeSet({ app, products: [{ state, targets: { AR: { currency: 'USD', amount: '59.99' } } }], createdAt: NOW });
    const sync = await a.planOfferSync({ rules: r, base, states: [state], createdAt: NOW });
    expect(sync.manualActions).toEqual([]);
    expect(sync.changeSet.ops.map((op) => op.kind)).toEqual(['setPrice', 'updateOfferPrices']);
    expect((sync.changeSet.ops[1] as PlayOfferOp).after!.phases[0].regions.AR).toEqual({ type: 'price', currency: 'USD', amount: '29.99' });
    expect(sync.changeSet.ops[1]).toMatchObject({ dependsOn: ['op-0001'] });
  });

  it('apply refuses, before sending, an op planned before Play moved the region', async () => {
    store.extraRegions = { AR: { currency: 'ARS', perUsd: 1000 } };
    const plan = await adapter().planOffers({ app, offers: [fixedSpec({ US: '29.99', AR: '24999' })], createdAt: NOW });
    expect((plan.changeSet.ops[0] as PlayOfferOp).after!.phases[0].regions.AR).toMatchObject({ currency: 'ARS' });
    store.extraRegions = { AR: { currency: 'USD', perUsd: 1 } };
    const run = await applyChangeSet(plan.changeSet, { adapter: adapter(), confirm: plan.hash });
    expect(run.ops[0]).toMatchObject({ status: 'failed', error: { code: 'REGION_CURRENCY_CHANGED', message: expect.stringMatching(/annual-fixed" was not sent.*AR is billed in USD now, but its new price is in ARS/) } });
    expect(store.writes()).toEqual([]);
  });

  it("Google's own refusal names the region instead of pointing at the regions version", async () => {
    store.extraRegions = { AR: { currency: 'ARS', perUsd: 1000 } };
    const spec = { ...fixedSpec({ US: '29.99', AR: '24999' }), play: { regionsVersion: '2024/01' } };
    const plan = await adapter().planOffers({ app, offers: [spec], createdAt: NOW });
    store.extraRegions = { AR: { currency: 'USD', perUsd: 1 } };
    const run = await applyChangeSet(plan.changeSet, { adapter: adapter(), confirm: plan.hash });
    const error = run.ops[0].error!;
    expect(error).toMatchObject({ code: 'REGION_CURRENCY_CHANGED', message: expect.stringMatching(/bills AR in USD.*price sent is in ARS/) });
    expect(error.message).not.toMatch(/regions version is current/);
  });

  it("Google's out-of-range price refusal becomes PRICE_OUT_OF_RANGE naming the region", async () => {
    const plan = await adapter().planOffers({ app, offers: [fixedSpec({ US: '29.99' })], createdAt: NOW });
    // Example wording: Google documents neither its per-region limits nor this message
    fetchMock.mockImplementation((async (...args: Parameters<typeof store.handle>) => {
      const options = args[2] as { method?: string } | undefined;
      if (options?.method === 'POST' || options?.method === 'PATCH') {
        if (!String(args[1]).endsWith(':convertRegionPrices')) {
          throw new ApiError('Price for region US is below the minimum allowed price.', { status: 400, platform: 'google' });
        }
      }
      return store.handle(...args);
    }) as never);
    const run = await applyChangeSet(plan.changeSet, { adapter: adapter(), confirm: plan.hash });
    expect(run.ops[0]).toMatchObject({
      status: 'failed',
      error: { code: 'PRICE_OUT_OF_RANGE', message: expect.stringMatching(/annual-fixed.*PRICE_OUT_OF_RANGE: Google Play refused the price for US.*Google said: "Price for region US is below the minimum allowed price\."/) },
    });
    // The message already says what to do: no generic create hint after it
    expect(run.ops[0].error!.message).not.toMatch(/Check the offer ID is unused/);
  });

  it('a pinned regions version other than the current one is planned against stored currencies, with a warning', async () => {
    const spec = { ...fixedSpec({ US: '29.99', AR: '24999' }), play: { regionsVersion: '2022/02' } };
    const plan = await adapter().planOffers({ app, offers: [spec], createdAt: NOW });
    expect((plan.changeSet.ops[0] as PlayOfferOp).after!.phases[0].regions.AR).toEqual({ type: 'price', currency: 'ARS', amount: '24999' });
    expect(plan.entries[0].warnings.join('\n')).toMatch(/2022\/02 is not Play's current regions version \(2025\/03\)/);
  });
});

describe('offer phase prices against Google Play price ranges (PRI-190)', () => {
  const pennySpec: OfferSpec = {
    id: 'penny',
    kind: 'play.offer',
    productRef: annual,
    mode: 'PAY_UP_FRONT',
    duration: 'P1Y',
    pricing: { type: 'fixed', prices: { US: '0.01', GB: '9.99', JP: '4900' } },
    eligibility: { type: 'play.targeting', rule: { type: 'developerDetermined' } },
    territories: 'all',
    syncWithBase: false,
  };
  const sentPrices = () => {
    const body = store.calls.find((c) => c.method === 'POST' && c.path.endsWith('/offers'))?.body as { phases: Array<{ regionalConfigs: Array<{ regionCode: string; price?: { currencyCode: string; units?: string; nanos?: number } }> }> };
    return Object.fromEntries(body.phases[0].regionalConfigs.map((c) => [c.regionCode, c.price && `${c.price.currencyCode} ${moneyToDecimal(c.price.units, c.price.nanos)}`]));
  };

  it('plans a price below the minimum raised to it and sends exactly that', async () => {
    const plan = await adapter().planOffers({ app, offers: [pennySpec], createdAt: NOW });
    expect((plan.changeSet.ops[0] as PlayOfferOp).after!.phases[0].regions.US).toEqual({ type: 'price', currency: 'USD', amount: '0.05' });
    expect(plan.entries[0].warnings).toContainEqual(expect.stringMatching(/^US: USD 0\.01 is below Google Play's minimum of USD 0\.05/));
    const run = await applyChangeSet(plan.changeSet, { adapter: adapter(), confirm: plan.hash });
    expect(run.ops[0].status).toBe('ok');
    expect(run.ops[0].response).not.toHaveProperty('priceRangeWarnings');
    expect(sentPrices().US).toBe('USD 0.05');
  });

  it("sends an op's price outside the range unchanged (it was decided in the plan) and records the warning", async () => {
    const plan = await adapter().planOffers({ app, offers: [pennySpec], createdAt: NOW });
    const op = structuredClone(plan.changeSet.ops[0]) as PlayOfferOp;
    // A plan made before the range check (or edited by hand)
    op.after!.phases[0].regions.US = { type: 'price', currency: 'USD', amount: '0.01' };
    const response = await adapter().applyOffer(op, { observed: null });
    expect(sentPrices().US).toBe('USD 0.01');
    expect(response.priceRangeWarnings).toEqual([expect.stringMatching(/^US: USD 0\.01 is below Google Play's minimum of USD 0\.05 there; sent unchanged as planned/)]);
    expect(response.warning).toBe((response.priceRangeWarnings as string[])[0]);
  });

  it("keeps Google's refusal of an out-of-range offer price as PRICE_OUT_OF_RANGE, with the warning in the partial response", async () => {
    const plan = await adapter().planOffers({ app, offers: [pennySpec], createdAt: NOW });
    const op = structuredClone(plan.changeSet.ops[0]) as PlayOfferOp;
    op.after!.phases[0].regions.US = { type: 'price', currency: 'USD', amount: '0.01' };
    fetchMock.mockImplementation((async (credentials: unknown, path: string, options: { method?: string } = {}) => {
      if (options.method === 'POST' && path.endsWith('/offers')) throw new ApiError('Price for region US is below the minimum price.', { status: 400, platform: 'google' });
      return store.handle(credentials, path, options as never);
    }) as never);
    await expect(adapter().applyOffer(op, { observed: null })).rejects.toMatchObject({
      code: 'PRICE_OUT_OF_RANGE',
      partialResponse: { createSent: true, priceRangeWarnings: [expect.stringMatching(/^US: USD 0\.01 is below/)] },
    });
  });
});
