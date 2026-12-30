import { describe, it, expect } from 'vitest';
import {
  checkChangeSetRules,
  checkPlayOfferOpRules,
  classifyPlayOfferOp,
  computePlayOfferIdempotencyKey,
  createRun,
  derivePlayPhasePrices,
  changedPlayOfferFields,
  describePlayOfferWindow,
  playOfferWindowChanges,
  isRfc3339Timestamp,
  playOfferEnded,
  playOfferStateMatches,
  invertPlayOfferOp,
  buildUndoChangeSet,
  planPlayOfferSync,
  playRuleKey,
  parseChangeSet,
  parseRun,
  planPlayOfferChanges,
  playPercentTargets,
  samePlayDuration,
  serializeRun,
  type ChangeSet,
  type OfferSpec,
  type PlayOfferOp,
  type PlayOfferState,
  type ProductPriceState,
  type ProductRef,
  type StoreOffer,
} from '..';

const product: ProductRef = { platform: 'google', type: 'subscription', productId: 'com.example.pro', basePlanId: 'annual' };
const app = { packageName: 'com.example.app' };

function state(over: Partial<PlayOfferState> = {}): PlayOfferState {
  return {
    kind: 'play.offer',
    key: 'annual-half-off',
    state: 'ACTIVE',
    phases: [{ duration: 'P1Y', recurrenceCount: 1, regions: { US: { type: 'relativeDiscount', fraction: '0.5' }, GB: { type: 'relativeDiscount', fraction: '0.5' } } }],
    targeting: { type: 'developerDetermined' },
    tags: ['rc-customer-center', 'rc-ignore-offer'],
    regions: { US: { newSubscriberAvailability: true }, GB: { newSubscriberAvailability: true } },
    ...over,
  };
}

function op(kind: PlayOfferOp['kind'], before: PlayOfferState | null, after: PlayOfferState | null, extra: Partial<PlayOfferOp> = {}): PlayOfferOp {
  const o = { id: 'op-0001', kind, platform: 'google' as const, target: { product, offer: { kind: 'play.offer' as const, key: (after ?? before)!.key } }, before, after, regionsVersion: '2025/03', ...extra };
  return { ...o, idempotencyKey: computePlayOfferIdempotencyKey(o) };
}

function store(s: PlayOfferState, problems?: string[]): StoreOffer {
  return {
    kind: 'play.offer',
    storeId: `com.example.pro/annual/${s.key}`,
    key: s.key,
    mode: null,
    duration: null,
    prices: {},
    ...(problems ? { problems } : {}),
    play: { productId: 'com.example.pro', basePlanId: 'annual', offer: s },
  };
}

const base: ProductPriceState = {
  product,
  capturedAt: '2030-01-01T00:00:00Z',
  territories: {
    US: { territory: 'US', currency: 'USD', current: { currency: 'USD', amount: '59.99' }, availability: 'AVAILABLE' },
    GB: { territory: 'GB', currency: 'GBP', current: { currency: 'GBP', amount: '49.99' }, availability: 'NO_NEW_SUBSCRIBERS' },
    JP: { territory: 'JP', currency: 'JPY', current: { currency: 'JPY', amount: '9800' } },
  },
};

describe('Play offer op rules', () => {
  it('accepts the ops of a valid lifecycle', () => {
    expect(checkPlayOfferOpRules(op('createOffer', null, state()), 'google')).toEqual([]);
    expect(checkPlayOfferOpRules(op('deactivateOffer', state(), state({ state: 'INACTIVE' })), 'google')).toEqual([]);
    expect(checkPlayOfferOpRules(op('activateOffer', state({ state: 'DRAFT' }), state()), 'google')).toEqual([]);
    expect(checkPlayOfferOpRules(op('deleteOffer', state({ state: 'DRAFT' }), null), 'google')).toEqual([]);
    const repriced = state({ phases: [{ ...state().phases[0], regions: { US: { type: 'relativeDiscount', fraction: '0.4' }, GB: { type: 'relativeDiscount', fraction: '0.5' } } }] });
    expect(checkPlayOfferOpRules(op('updateOfferPrices', state(), repriced), 'google')).toEqual([]);
  });

  it("refuses what Play doesn't allow or the plan can't express", () => {
    const problems = (o: PlayOfferOp, platform: 'apple' | 'google' = 'google') => checkPlayOfferOpRules(o, platform).join('\n');
    expect(problems(op('deleteOffer', state(), null))).toMatch(/deletes only draft offers/);
    expect(problems(op('createOffer', null, state({ state: 'INACTIVE' })))).toMatch(/can't be created INACTIVE/);
    expect(problems(op('createOffer', null, state(), { regionsVersion: undefined }))).toMatch(/needs regionsVersion/);
    expect(problems(op('updateOfferPrices', state(), state({ tags: ['rc-customer-center'] })))).toMatch(/changes phase prices only/);
    expect(problems(op('updateOffer', state(), state({ state: 'INACTIVE', tags: [] })))).toMatch(/doesn't change the offer's state/);
    expect(problems(op('deactivateOffer', state({ state: 'DRAFT' }), state({ state: 'INACTIVE' })))).toMatch(/goes from ACTIVE to INACTIVE/);
    expect(problems(op('createOffer', null, state({ regions: { US: { newSubscriberAvailability: true } } })))).toMatch(/must price exactly the offer's regions/);
    expect(problems(op('createOffer', null, state({ key: 'Bad_Id' })))).toMatch(/lower-case letters, digits and hyphens/);
    expect(problems(op('createOffer', null, state()), 'apple')).toMatch(/Play offer op in a change set for an apple app/);
    expect(problems({ ...op('createOffer', null, state()), idempotencyKey: 'x' })).toMatch(/idempotencyKey doesn't match/);
  });

  it('round-trips through a plan file and a run log, and stays out of Apple plans', () => {
    const changeSet: ChangeSet = { schemaVersion: 1, kind: 'pricingkit.changeset', id: 'p', createdAt: '2030-01-01T00:00:00Z', app, ops: [op('createOffer', null, state())] };
    expect(parseChangeSet(JSON.stringify(changeSet))).toEqual(changeSet);
    expect(checkChangeSetRules({ ...changeSet, app: { bundleId: 'com.example.app' } }).join()).toMatch(/Play offer op in a change set for an apple app/);
    const run = createRun(changeSet, { now: '2030-01-01T00:00:00Z' });
    run.ops[0].observedOffer = state();
    expect(parseRun(serializeRun(run)).ops[0].observedOffer).toEqual(state());
  });
});

describe('Play offer start and end times', () => {
  const ends = state({ endTime: '2027-01-31T00:00:00Z' });

  it('accepts RFC 3339 timestamps only', () => {
    for (const ok of ['2027-01-31T00:00:00Z', '2027-01-31T23:59:59.123456789Z', '2027-01-31T08:00:00+05:30', '2024-02-29T00:00:00Z']) expect(isRfc3339Timestamp(ok)).toBe(true);
    for (const bad of ['2027-01-31', '2027-02-30T00:00:00Z', '2027-01-31T24:00:00Z', '2027-01-31 00:00:00Z', '2027-01-31T00:00:00', 1798675200, null]) expect(isRfc3339Timestamp(bad)).toBe(false);
  });

  it('are part of what an offer is: matching, classifying and the plan file', () => {
    expect(playOfferStateMatches(ends, state())).toBe(false);
    expect(playOfferStateMatches(ends, state({ endTime: '2027-01-31T00:00:00.000Z' }))).toBe(true);
    expect(playOfferStateMatches(ends, state({ endTime: '2027-01-31T01:00:00+01:00' }))).toBe(true);
    const deactivate = op('deactivateOffer', ends, { ...ends, state: 'INACTIVE' });
    expect(checkPlayOfferOpRules(deactivate, 'google')).toEqual([]);
    expect(classifyPlayOfferOp(deactivate, [store(ends)]).kind).toBe('ready');
    // The same offer without its end time is not the one the plan read
    expect(classifyPlayOfferOp(deactivate, [store(state())]).kind).toBe('drifted');
    const changeSet: ChangeSet = { schemaVersion: 1, kind: 'pricingkit.changeset', id: 'p', createdAt: '2030-01-01T00:00:00Z', app, ops: [deactivate] };
    expect(parseChangeSet(JSON.stringify(changeSet))).toEqual(changeSet);
    const bad = { ...changeSet, ops: [{ ...deactivate, before: { ...ends, endTime: 'soon' } }] };
    expect(() => parseChangeSet(JSON.stringify(bad))).toThrow(/RFC 3339/);
  });

  it('creates may set them; updateOffer changes them (updateMask names them); updateOfferPrices never does', () => {
    const problems = (o: PlayOfferOp) => checkPlayOfferOpRules(o, 'google').join('\n');
    expect(checkPlayOfferOpRules(op('createOffer', null, state({ startTime: '2027-01-01T00:00:00Z', endTime: '2027-01-31T00:00:00Z' })), 'google')).toEqual([]);
    expect(problems(op('createOffer', null, state({ startTime: '2027-02-01T00:00:00Z', endTime: '2027-01-31T00:00:00Z' })))).toMatch(/endTime must be after startTime/);
    const repriced = (s: PlayOfferState) => ({ ...s, phases: [{ ...s.phases[0], regions: { ...s.phases[0].regions, US: { type: 'relativeDiscount' as const, fraction: '0.4' } } }] });
    expect(checkPlayOfferOpRules(op('updateOfferPrices', ends, repriced(ends)), 'google')).toEqual([]);
    expect(problems(op('updateOfferPrices', ends, repriced(state())))).toMatch(/use updateOffer for the start or end time/);
    // Time only, time and prices, and clearing
    const later = { ...ends, endTime: '2027-02-28T00:00:00Z' };
    expect(checkPlayOfferOpRules(op('updateOffer', ends, later), 'google')).toEqual([]);
    expect(changedPlayOfferFields(ends, later)).toEqual(['endTime']);
    expect(changedPlayOfferFields(state(), repriced(state({ startTime: '2027-01-01T00:00:00Z' })))).toEqual(['phases', 'startTime']);
    expect(changedPlayOfferFields(ends, state())).toEqual(['endTime']);
    expect(changedPlayOfferFields(ends, state({ endTime: '2027-01-31T01:00:00+01:00' }))).toEqual([]);
    expect(playOfferWindowChanges(state(), ends)).toEqual(['endTime: none -> 2027-01-31T00:00:00Z']);
    expect(playOfferWindowChanges(ends, state({ startTime: '2026-12-01T00:00:00Z' }))).toEqual(['startTime: none -> 2026-12-01T00:00:00Z', 'endTime: 2027-01-31T00:00:00Z -> none']);
    // Undo restores the earlier times, or clears one the op added
    expect(invertPlayOfferOp(op('updateOffer', ends, later)).op).toMatchObject({ kind: 'updateOffer', before: later, after: ends });
    const inverseOfAdd = invertPlayOfferOp(op('updateOffer', state(), ends)).op!;
    expect(inverseOfAdd.after).toEqual(state());
    expect(changedPlayOfferFields(inverseOfAdd.before!, inverseOfAdd.after!)).toEqual(['endTime']);
    expect(invertPlayOfferOp(op('updateOfferPrices', ends, repriced(ends))).op?.after).toEqual(ends);
  });

  it('undo of deleting a draft with a start or end time re-creates it with its times (PRI-249 review)', () => {
    const draft = state({ state: 'DRAFT', endTime: '2031-01-31T00:00:00Z' });
    const del = op('deleteOffer', draft, null);
    expect(checkPlayOfferOpRules(del, 'google')).toEqual([]);
    expect(checkPlayOfferOpRules({ id: 'op-0001', ...invertPlayOfferOp(del).op! }, 'google')).toEqual([]);
    const changeSet: ChangeSet = { schemaVersion: 3, kind: 'pricingkit.changeset', id: 'p', createdAt: '2030-01-01T00:00:00Z', app, ops: [del] };
    const run = createRun(changeSet, { now: '2030-01-01T00:00:00Z' });
    run.ops[0].status = 'ok';
    run.ops[0].attempts = 1;
    const undo = buildUndoChangeSet(changeSet, run);
    expect(undo.ops).toMatchObject([{ kind: 'createOffer', after: { state: 'DRAFT', endTime: '2031-01-31T00:00:00Z' } }]);
    expect(undo.notReversible?.map((n) => n.reason).join()).toMatch(/with its start and end time/);
  });

  it('describes the window and whether the offer has ended', () => {
    const now = new Date('2027-01-15T00:00:00Z');
    expect(describePlayOfferWindow(state(), now)).toBeUndefined();
    expect(describePlayOfferWindow(ends, now)).toBe('Ends 2027-01-31');
    expect(describePlayOfferWindow({ startTime: '2027-02-01T00:00:00Z', endTime: '2027-03-01T00:00:00Z' }, now)).toBe('Starts 2027-02-01 · Ends 2027-03-01');
    expect(describePlayOfferWindow({ startTime: '2027-01-01T00:00:00Z', endTime: '2027-01-15T01:00:00+02:00' }, now)).toBe('Started 2027-01-01 · Ended 2027-01-14');
    expect(playOfferEnded(ends, now)).toBe(false);
    expect(playOfferEnded(ends, new Date('2027-01-31T00:00:00Z'))).toBe(true);
    expect(playOfferEnded(state(), now)).toBe(false);
  });
});

describe('classifying a Play offer op against what Play holds', () => {
  it('create: ready when missing, done when it matches, activation-only for a matching draft, drift otherwise', () => {
    const create = op('createOffer', null, state());
    expect(classifyPlayOfferOp(create, []).kind).toBe('ready');
    expect(classifyPlayOfferOp(create, [store(state())]).kind).toBe('atTarget');
    expect(classifyPlayOfferOp(create, [store(state({ state: 'DRAFT' }))])).toMatchObject({ kind: 'ready', pending: ['activate'] });
    expect(classifyPlayOfferOp(create, [store(state({ tags: [] }))])).toMatchObject({ kind: 'drifted', message: expect.stringMatching(/already exists/) });
    expect(classifyPlayOfferOp(create, [store(state({ state: 'INACTIVE' }))]).kind).toBe('drifted');
    expect(classifyPlayOfferOp(create, [store(state(), ['unknown field x'])])).toMatchObject({ kind: 'drifted', message: expect.stringMatching(/can't be read unambiguously/) });
    expect(classifyPlayOfferOp(create, [store(state()), store(state())]).kind).toBe('drifted');
    // An offer with this ID on another base plan is not this one
    expect(classifyPlayOfferOp(create, [{ ...store(state()), play: { productId: 'com.example.pro', basePlanId: 'monthly', offer: state() } }]).kind).toBe('ready');
  });

  it('state changes and deletes', () => {
    const deactivate = op('deactivateOffer', state(), state({ state: 'INACTIVE' }));
    expect(classifyPlayOfferOp(deactivate, [store(state())]).kind).toBe('ready');
    expect(classifyPlayOfferOp(deactivate, [store(state({ state: 'INACTIVE' }))]).kind).toBe('atTarget');
    expect(classifyPlayOfferOp(deactivate, []).kind).toBe('drifted');
    const del = op('deleteOffer', state({ state: 'DRAFT' }), null);
    expect(classifyPlayOfferOp(del, []).kind).toBe('atTarget');
    expect(classifyPlayOfferOp(del, [store(state({ state: 'DRAFT' }))]).kind).toBe('ready');
    expect(classifyPlayOfferOp(del, [store(state())]).kind).toBe('drifted');
  });
});

describe('undoing Play offer ops', () => {
  it('maps every op to the op that restores it, with what it cannot restore', () => {
    expect(invertPlayOfferOp(op('createOffer', null, state()))).toMatchObject({ op: { kind: 'deactivateOffer', after: { state: 'INACTIVE' } }, caveat: expect.stringMatching(/only draft offers/) });
    expect(invertPlayOfferOp(op('createOffer', null, state({ state: 'DRAFT' })))).toMatchObject({ op: { kind: 'deleteOffer' } });
    // A failed create: what the run log says was sent decides
    const failed = (response: Record<string, unknown>) => invertPlayOfferOp(op('createOffer', null, state()), { failed: true, response });
    expect(failed({ createSent: true, created: true, activationSent: true, activated: false })).toMatchObject({ op: { kind: 'deleteOffer', before: { state: 'DRAFT' } } });
    expect(failed({ createSent: true, activationSent: false })).toMatchObject({ op: { kind: 'deleteOffer', before: { state: 'DRAFT' } }, caveat: expect.stringMatching(/at most a draft/) });
    expect(failed({ createSent: true, created: true, activationSent: true, activated: 'unknown' })).toEqual({ notReversible: expect.stringMatching(/may be ACTIVE or still a draft/) });
    expect(failed({})).toEqual({ notReversible: expect.stringMatching(/doesn't say how far/) });
    expect(invertPlayOfferOp(op('activateOffer', state({ state: 'INACTIVE' }), state()))).toMatchObject({ op: { kind: 'deactivateOffer', after: { state: 'INACTIVE' } } });
    expect(invertPlayOfferOp(op('activateOffer', state({ state: 'DRAFT' }), state())).caveat).toMatch(/can't return to draft/);
    expect(invertPlayOfferOp(op('deactivateOffer', state(), state({ state: 'INACTIVE' })))).toMatchObject({ op: { kind: 'activateOffer', after: { state: 'ACTIVE' } } });
    const tags = invertPlayOfferOp(op('updateOffer', state(), state({ tags: [] })));
    expect(tags.op).toMatchObject({ kind: 'updateOffer', before: { tags: [] }, after: { tags: ['rc-customer-center', 'rc-ignore-offer'] }, regionsVersion: '2025/03' });
    expect(invertPlayOfferOp(op('deleteOffer', state({ state: 'DRAFT' }), null))).toMatchObject({ op: { kind: 'createOffer', after: { state: 'DRAFT' } } });
    expect(invertPlayOfferOp(op('deleteOffer', state({ state: 'DRAFT' }), null, { regionsVersion: undefined })).notReversible).toMatch(/no regionsVersion/);
  });

  it('keeps regions the run log found in an old currency at their new config, also for a failed update', () => {
    const priced = state({
      phases: [{ duration: 'P1Y', recurrenceCount: 1, regions: { US: { type: 'price', currency: 'USD', amount: '39.99' }, GB: { type: 'price', currency: 'GBP', amount: '29.99' } } }],
    });
    const update = op('updateOfferPrices', priced, state());
    for (const failed of [false, true]) {
      const inverse = invertPlayOfferOp(update, { failed, response: { oldCurrencyRegions: ['GB'] } });
      expect(inverse.op!.after!.phases[0].regions).toEqual({ US: { type: 'price', currency: 'USD', amount: '39.99' }, GB: { type: 'relativeDiscount', fraction: '0.5' } });
      expect(inverse.caveat).toMatch(/GB keeps its new price/);
    }
    // Not recorded (older run logs, or not checked): everything goes back, as before
    expect(invertPlayOfferOp(update).op!.after).toEqual(priced);
    // Junk and regions without a currency before are ignored
    expect(invertPlayOfferOp(update, { response: { oldCurrencyRegions: ['FR', 7] } }).op!.after).toEqual(priced);
    expect(invertPlayOfferOp(op('updateOfferPrices', state(), priced), { response: { oldCurrencyRegions: ['GB'] } }).op!.after).toEqual(state());
    // Every region recorded: nothing left to undo
    expect(invertPlayOfferOp(update, { response: { oldCurrencyRegions: ['GB', 'US'] } })).toEqual({ notReversible: expect.stringMatching(/GB, US keep their new price.*Nothing else to undo/) });
  });
});

describe('Play phase prices per region', () => {
  const phase = { duration: 'P1Y', recurrenceCount: 1 };
  it('estimates relative discounts and absolute discounts, and checks fixed prices against the base', () => {
    const relative = derivePlayPhasePrices({ pricing: { type: 'play.relativeDiscount', fraction: '0.5' }, phase, billingPeriod: 'P1Y', base, territories: 'all' });
    expect(relative.map((r) => [r.region, r.offerPrice, r.discount, r.newSubscriberAvailability])).toEqual([
      ['GB', '25', '24.99', false],
      ['JP', '4900', '4900', true],
      ['US', '30', '29.99', true],
    ]);
    const absolute = derivePlayPhasePrices({ pricing: { type: 'play.absoluteDiscount', amounts: { US: '10', GB: '60' } }, phase, billingPeriod: 'P1Y', base, territories: 'all' });
    expect(absolute.find((r) => r.region === 'US')).toMatchObject({ ok: true, offerPrice: '49.99', config: { type: 'absoluteDiscount', currency: 'USD', amount: '10' } });
    expect(absolute.find((r) => r.region === 'GB')!.flags[0].code).toBe('DISCOUNT_TOO_LARGE');
    const fixed = derivePlayPhasePrices({ pricing: { type: 'fixed', prices: { US: '29.99', GB: '59.99' } }, phase, billingPeriod: 'P1Y', base, territories: 'all' });
    expect(fixed.find((r) => r.region === 'US')).toMatchObject({ ok: true, discount: '30' });
    // Not below the base: priced at the highest Play price below it, with a warning (PRI-227)
    expect(fixed.find((r) => r.region === 'GB')).toMatchObject({ ok: true, offerPrice: '49.98', flags: [{ code: 'NOT_BELOW_CURRENT', severity: 'warning' }] });
  });

  it("prices percent-of-current with Play's own prices, prorated over the phase", () => {
    // A 1-year phase on a monthly base plan: 12 x price x 50%
    const monthly: ProductPriceState = { ...base, territories: { US: { territory: 'US', currency: 'USD', current: { currency: 'USD', amount: '5.99' } } } };
    const rows = derivePlayPhasePrices({
      pricing: { type: 'percentOfCurrent', percent: '50', snap: 'nearest' },
      phase,
      billingPeriod: 'P1M',
      base: monthly,
      territories: 'all',
      snapped: { resolved: { US: { currency: 'USD', amount: '35.99' } }, unresolved: {} },
    });
    expect(rows[0]).toMatchObject({ ok: true, proratedBase: '71.88', exactTarget: '35.94', offerPrice: '35.99', deviation: '0.05', config: { type: 'price', amount: '35.99' } });
    const unresolved = derivePlayPhasePrices({ pricing: { type: 'percentOfCurrent', percent: '50', snap: 'nearest' }, phase, billingPeriod: 'P1M', base: monthly, territories: 'all', snapped: { resolved: {}, unresolved: { US: 'Play returned no usable price' } } });
    expect(unresolved[0].flags[0]).toMatchObject({ code: 'NO_PLAY_PRICE', message: 'Play returned no usable price' });
    // Weeks against months: no exact ratio
    const weeks = derivePlayPhasePrices({ pricing: { type: 'percentOfCurrent', percent: '50', snap: 'nearest' }, phase: { duration: 'P1W', recurrenceCount: 1 }, billingPeriod: 'P1M', base: monthly, territories: 'all' });
    expect(weeks[0].flags.map((f) => f.code)).toContain('SPAN_NOT_COMPARABLE');
    expect(weeks[0].ok).toBe(false);
    expect(samePlayDuration('P1W', 'P7D')).toBe(true);
    expect(samePlayDuration('P1Y', 'P12M')).toBe(true);
  });

  describe('a region Play moved to a new billing currency (AR ARS -> USD)', () => {
    const moved: ProductPriceState = { ...base, territories: { AR: { territory: 'AR', currency: 'USD', current: { currency: 'ARS', amount: '50000' } } } };
    const rates = [{ rates: { ARS: '1000' }, source: 'test rates' }];

    it('prices percentOfCurrent from the base price converted at the given rate, and warns with both currencies and the rate', () => {
      const pricing = { type: 'percentOfCurrent', percent: '50', snap: 'nearest' } as const;
      expect(playPercentTargets({ pricing, phase, billingPeriod: 'P1Y', base: moved, territories: 'all', conversionRates: rates })).toEqual({ AR: { currency: 'USD', amount: '25' } });
      const [row] = derivePlayPhasePrices({ pricing, phase, billingPeriod: 'P1Y', base: moved, territories: 'all', conversionRates: rates, snapped: { resolved: { AR: { currency: 'USD', amount: '24.99' } }, unresolved: {} } });
      expect(row).toMatchObject({ ok: true, currency: 'USD', basePrice: '50', config: { type: 'price', currency: 'USD', amount: '24.99' } });
      expect(row.flags).toEqual([
        expect.objectContaining({ code: 'CURRENCY_CONVERTED', severity: 'warning', message: expect.stringMatching(/AR: billing now in USD \(was ARS 50000\): converted ARS 50000 to USD 50 at 1 USD = 1000 ARS \(test rates\)/) }),
      ]);
    });

    it('reads a fixed price or amount off as written in the old currency and converts it', () => {
      const [fixed] = derivePlayPhasePrices({ pricing: { type: 'fixed', prices: { AR: '24999' } }, phase, billingPeriod: 'P1Y', base: moved, territories: 'all', conversionRates: rates });
      expect(fixed).toMatchObject({ ok: true, config: { type: 'price', currency: 'USD', amount: '25' } });
      expect(fixed.flags.map((f) => f.message).join('\n')).toMatch(/the rule's price converted ARS 24999 to USD 24\.999 at 1 USD = 1000 ARS \(test rates\), rounded to USD 25/);
      const [absolute] = derivePlayPhasePrices({ pricing: { type: 'play.absoluteDiscount', amounts: { AR: '10000' } }, phase, billingPeriod: 'P1Y', base: moved, territories: 'all', conversionRates: rates });
      expect(absolute).toMatchObject({ ok: true, offerPrice: '40', config: { type: 'absoluteDiscount', currency: 'USD', amount: '10' } });
    });

    it('keeps the CURRENCY_MISMATCH error when no rate table has both currencies (never a rate of 1)', () => {
      const pricing = { type: 'percentOfCurrent', percent: '50', snap: 'nearest' } as const;
      const none = [{ rates: { EUR: '0.9' }, source: 'no ARS' }];
      expect(playPercentTargets({ pricing, phase, billingPeriod: 'P1Y', base: moved, territories: 'all', conversionRates: none })).toEqual({});
      const [row] = derivePlayPhasePrices({ pricing, phase, billingPeriod: 'P1Y', base: moved, territories: 'all', conversionRates: none });
      expect(row.ok).toBe(false);
      expect(row.flags[0]).toMatchObject({ code: 'CURRENCY_MISMATCH', severity: 'error', message: expect.stringMatching(/No exchange rate from ARS to USD/) });
    });

    it('relative discounts carry no amount: not converted, only the warning', () => {
      const [row] = derivePlayPhasePrices({ pricing: { type: 'play.relativeDiscount', fraction: '0.5' }, phase, billingPeriod: 'P1Y', base: moved, territories: 'all', conversionRates: rates });
      expect(row).toMatchObject({ ok: true, config: { type: 'relativeDiscount', fraction: '0.5' } });
      expect(row.flags.map((f) => [f.code, f.severity])).toEqual([['CURRENCY_MISMATCH', 'warning']]);
    });
  });
});

describe('planning Play offers (pure)', () => {
  const spec: OfferSpec = {
    id: 'annual-half-off',
    kind: 'play.offer',
    productRef: product,
    mode: 'PAY_UP_FRONT',
    duration: 'P1Y',
    pricing: { type: 'play.relativeDiscount', fraction: '0.5' },
    eligibility: { type: 'play.targeting', rule: { type: 'developerDetermined' } },
    tags: ['rc-ignore-offer', 'rc-customer-center'],
    territories: 'all',
    syncWithBase: false,
  };
  const input = { spec, billingPeriod: 'P1Y', base, existing: [] as StoreOffer[], regionsVersion: '2025/03' };

  it('creates the offer in every base plan region, following the base plan’s availability', () => {
    const plan = planPlayOfferChanges({ app, inputs: [input], createdAt: '2030-01-01T00:00:00Z' });
    const created = plan.changeSet.ops[0] as PlayOfferOp;
    expect(created.after!.regions).toEqual({ GB: { newSubscriberAvailability: false }, JP: { newSubscriberAvailability: true }, US: { newSubscriberAvailability: true } });
    expect(created.after!.tags).toEqual(['rc-customer-center', 'rc-ignore-offer']);
    expect(plan.entries[0].warnings.join()).toMatch(/GB: the base plan is closed to new subscribers/);
    expect(plan.entries[0].play!.changes.map((c) => c.region)).toEqual(['GB', 'JP', 'US']);
  });

  it('refuses without a regions version, without eligibility, and a two-phase offer it would have to restructure', () => {
    const noVersion = planPlayOfferChanges({ app, inputs: [{ ...input, regionsVersion: undefined }] });
    expect(noVersion.entries[0].refusals[0]).toMatchObject({ code: 'MISSING_SETTINGS', message: expect.stringMatching(/regionsVersion/) });
    const noEligibility = planPlayOfferChanges({ app, inputs: [{ ...input, spec: { ...spec, eligibility: undefined } }] });
    expect(noEligibility.entries[0].refusals[0].code).toBe('MISSING_SETTINGS');
    const twoPhases = state({ phases: [{ duration: 'P1W', recurrenceCount: 1, regions: { US: { type: 'free' }, GB: { type: 'free' } } }, state().phases[0]] });
    const refused = planPlayOfferChanges({ app, inputs: [{ ...input, existing: [store(twoPhases)] }] });
    expect(refused.entries[0].refusals[0].code).toBe('TERMS_IMMUTABLE');
    expect(refused.changeSet.ops).toEqual([]);
  });
});

describe('review fixes', () => {
  it('keeps a failed op in undo after client-side retries, even when the last answer was a 4xx', () => {
    const changeSet: ChangeSet = {
      schemaVersion: 1,
      kind: 'pricingkit.changeset',
      id: 'p',
      createdAt: '2030-01-01T00:00:00Z',
      app,
      ops: [{ ...op('deactivateOffer', state(), state({ state: 'INACTIVE' })), id: 'op-0001' }],
    };
    const failedRun = (clientAttempts?: number) => {
      const run = createRun(changeSet, { now: '2030-01-01T00:00:00Z' });
      run.ops[0] = { ...run.ops[0], status: 'failed', attempts: 1, error: { message: 'refused', status: 400, ...(clientAttempts ? { clientAttempts } : {}) } };
      return run;
    };
    // One request, refused: it changed nothing, so there is nothing to undo
    expect(buildUndoChangeSet(changeSet, failedRun(1)).ops).toEqual([]);
    // The client retried (a 429, then the 400): an earlier request may have taken effect
    expect(buildUndoChangeSet(changeSet, failedRun(2)).ops).toMatchObject([{ kind: 'activateOffer' }]);
    expect(parseRun(serializeRun(failedRun(2))).ops[0].error?.clientAttempts).toBe(2);
  });

  it('warns that relative discounts other than 50% are sent as the share taken off (unconfirmed)', () => {
    const plan = (fraction: string) =>
      planPlayOfferChanges({
        app,
        inputs: [
          {
            spec: { id: 'x-off', kind: 'play.offer', productRef: product, mode: 'PAY_UP_FRONT', duration: 'P1Y', pricing: { type: 'play.relativeDiscount', fraction }, eligibility: { type: 'play.targeting', rule: { type: 'developerDetermined' } }, territories: 'all', syncWithBase: false },
            billingPeriod: 'P1Y',
            base,
            existing: [],
            regionsVersion: '2025/03',
          },
        ],
      }).entries[0].warnings.join('\n');
    expect(plan('0.3')).toMatch(/relativeDiscount 0\.3 is sent as the share taken off \(30% off\).*0\.8 represents an 80% discount.*Not yet confirmed/);
    expect(plan('0.5')).not.toMatch(/share taken off/);
  });

  it("refuses amounts with more decimals than the region's currency allows", () => {
    const rows = derivePlayPhasePrices({ pricing: { type: 'fixed', prices: { US: '29.999', JP: '4900.5' } }, phase: { duration: 'P1Y', recurrenceCount: 1 }, billingPeriod: 'P1Y', base, territories: 'all' });
    expect(rows.map((r) => [r.region, r.flags[0]?.code])).toEqual([
      ['JP', 'INVALID_AMOUNT'],
      ['US', 'INVALID_AMOUNT'],
    ]);
    const absolute = derivePlayPhasePrices({ pricing: { type: 'play.absoluteDiscount', amounts: { JP: '100.5' } }, phase: { duration: 'P1Y', recurrenceCount: 1 }, billingPeriod: 'P1Y', base, territories: 'all' });
    expect(absolute[0].flags[0].code).toBe('INVALID_AMOUNT');
  });

  it('prices a percent-of-current region whose Play price is further from the target than the threshold, with a warning', () => {
    const rows = derivePlayPhasePrices({
      pricing: { type: 'percentOfCurrent', percent: '50', snap: 'nearest' },
      phase: { duration: 'P1Y', recurrenceCount: 1 },
      billingPeriod: 'P1Y',
      base,
      territories: ['US'],
      snapped: { resolved: { US: { currency: 'USD', amount: '31.99' } }, unresolved: {} },
    });
    expect(rows[0]).toMatchObject({ ok: true, offerPrice: '31.99', config: { type: 'price', currency: 'USD', amount: '31.99' }, flags: [{ code: 'DEVIATION_ABOVE_THRESHOLD', severity: 'warning' }] });
    expect(rows[0].flags[0].message).toMatch(/written as Play's price/);
    const looser = derivePlayPhasePrices({
      pricing: { type: 'percentOfCurrent', percent: '50', snap: 'nearest' },
      phase: { duration: 'P1Y', recurrenceCount: 1 },
      billingPeriod: 'P1Y',
      base,
      territories: ['US'],
      snapped: { resolved: { US: { currency: 'USD', amount: '31.99' } }, unresolved: {} },
      deviationThreshold: '0.1',
    });
    expect(looser[0]).toMatchObject({ ok: true, flags: [] });
  });

  it('turns a discount the base no longer covers into a manual action in sync', () => {
    const offer = state({ key: 'ten-off', phases: [{ duration: 'P1Y', recurrenceCount: 1, regions: { US: { type: 'absoluteDiscount', currency: 'USD', amount: '70' }, GB: { type: 'absoluteDiscount', currency: 'GBP', amount: '10' } } }] });
    const plan = planPlayOfferSync({
      app,
      rules: [{ product, kind: 'play.offer', key: 'ten-off', pricing: { type: 'play.absoluteDiscount', amounts: { US: '70', GB: '10' } }, syncWithBase: true }],
      products: [{ product, billingPeriod: 'P1Y', base, offers: [store(offer)] }],
      regionsVersion: '2025/03',
    });
    expect(plan.manualActions).toMatchObject([{ code: 'RULE_NOT_APPLICABLE', territories: ['US'], message: expect.stringMatching(/no longer below the base price/) }]);
    expect(plan.changeSet.skipped?.some((s) => s.territory === 'US')).toBeFalsy();
    expect(plan.entries[0].action).toBe('manual');
  });

  it('syncs a region whose Play price is beyond the rule deviationThreshold to that price, with a warning, never a skip', () => {
    const offer = state({ key: 'half', phases: [{ duration: 'P1Y', recurrenceCount: 1, regions: { US: { type: 'price', currency: 'USD', amount: '25.99' } } }], regions: { US: { newSubscriberAvailability: true } } });
    const rule = { product, kind: 'play.offer' as const, key: 'half', pricing: { type: 'percentOfCurrent' as const, percent: '50', snap: 'nearest' as const }, syncWithBase: true, deviationThreshold: '0.01' };
    const plan = planPlayOfferSync({
      app,
      rules: [rule],
      products: [{ product, billingPeriod: 'P1Y', base, offers: [store(offer)] }],
      // 50% of 59.99 = 29.995; Play's price 31.99 is 6.6% away
      snaps: { [playRuleKey(rule)]: { resolved: { US: { currency: 'USD', amount: '31.99' } }, unresolved: {} } },
      regionsVersion: '2025/03',
    });
    expect(plan.changeSet.skipped ?? []).toEqual([]);
    expect(plan.changeSet.ops).toHaveLength(1);
    expect((plan.changeSet.ops[0] as PlayOfferOp).after?.phases[0].regions.US).toEqual({ type: 'price', currency: 'USD', amount: '31.99' });
    expect(plan.entries[0].warnings.join('\n')).toMatch(/US: Play's price 31\.99 is .* away from the target 29\.995 \(threshold 0\.01\)/);
    expect(plan.changeSet.warnings?.some((w) => /threshold 0\.01/.test(w.message))).toBe(true);
  });

  it('never reports an offer in step when the rule could not price some of its regions (PRI-99)', () => {
    const regions = { US: { newSubscriberAvailability: true }, DE: { newSubscriberAvailability: true } };
    const offer = state({ key: 'fixed-intro', regions, phases: [{ duration: 'P1Y', recurrenceCount: 1, regions: { US: { type: 'price', currency: 'USD', amount: '29.99' }, DE: { type: 'price', currency: 'EUR', amount: '24.99' } } }] });
    const sync = (pricing: Parameters<typeof planPlayOfferSync>[0]['rules'][number]['pricing'], o = offer) =>
      planPlayOfferSync({
        app,
        rules: [{ product, kind: 'play.offer', key: o.key, pricing, syncWithBase: true }],
        // The base plan has no price in DE (base has US, GB, JP only)
        products: [{ product, billingPeriod: 'P1Y', base, offers: [store(o)] }],
        regionsVersion: '2025/03',
      });

    const plan = sync({ type: 'fixed', prices: { US: '29.99', DE: '24.99' } });
    expect(plan.changeSet.ops).toEqual([]);
    expect(plan.changeSet.skipped).toMatchObject([{ territory: 'DE', reason: 'NOT_CONFIGURED' }]);
    expect(plan.manualActions).toMatchObject([{ code: 'RULE_NOT_APPLICABLE', territories: ['DE'], message: expect.stringMatching(/couldn't price 1 region of the Play offer "fixed-intro".*weren't checked/) }]);
    expect(plan.entries[0].action).toBe('manual');

    // A relative discount follows the base, but not in a region without a base price
    const relative = state({ key: 'half', regions, phases: [{ duration: 'P1Y', recurrenceCount: 1, regions: { US: { type: 'relativeDiscount', fraction: '0.5' }, DE: { type: 'relativeDiscount', fraction: '0.5' } } }] });
    const followed = sync({ type: 'play.relativeDiscount', fraction: '0.5' }, relative);
    expect(followed.manualActions).toMatchObject([{ code: 'RULE_NOT_APPLICABLE', territories: ['DE'] }]);
    expect(followed.entries[0].action).toBe('manual');

    // Fully priceable: still in step, no manual action
    const fine = sync({ type: 'fixed', prices: { US: '29.99' } }, state({ key: 'us-only', regions: { US: regions.US }, phases: [{ duration: 'P1Y', recurrenceCount: 1, regions: { US: { type: 'price', currency: 'USD', amount: '29.99' } } }] }));
    expect(fine.manualActions).toEqual([]);
    expect(fine.entries[0].action).toBe('none');
  });

  it('tags start with a letter', () => {
    expect(checkPlayOfferOpRules(op('createOffer', null, state({ tags: ['1-tag'] })), 'google').join()).toMatch(/offer tag "1-tag" must start with a lower-case letter/);
    expect(checkPlayOfferOpRules(op('createOffer', null, state({ tags: ['rc-customer-center'] })), 'google')).toEqual([]);
  });
});
