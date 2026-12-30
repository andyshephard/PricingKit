// Editing an existing Google Play offer (the web app's Edit, PRI-250):
// per-phase prices, regions added from the base plan, tags, eligibility and
// start/end time, planned against what Play holds into one updateOffer /
// updateOfferPrices op. Phase terms never change.
import { describe, it, expect } from 'vitest';
import {
  changeSetHash,
  parseChangeSet,
  planPlayOfferEdit,
  playOfferEditTargets,
  type PlayOfferEditInput,
  type PlayOfferOp,
  type PlayOfferState,
  type ProductPriceState,
  type ProductRef,
  type StoreOffer,
} from '..';

const product: ProductRef = { platform: 'google', type: 'subscription', productId: 'com.example.pro', basePlanId: 'annual' };
const app = { packageName: 'com.example.app' };
const createdAt = '2030-01-01T00:00:00Z';

function offerState(over: Partial<PlayOfferState> = {}): PlayOfferState {
  return {
    kind: 'play.offer',
    key: 'winback',
    state: 'ACTIVE',
    phases: [
      {
        duration: 'P1Y',
        recurrenceCount: 1,
        regions: { US: { type: 'price', currency: 'USD', amount: '29.99' }, GB: { type: 'price', currency: 'GBP', amount: '24.99' } },
      },
    ],
    targeting: { type: 'developerDetermined' },
    tags: ['rc-customer-center'],
    regions: { US: { newSubscriberAvailability: true }, GB: { newSubscriberAvailability: true } },
    ...over,
  };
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
  capturedAt: createdAt,
  territories: {
    US: { territory: 'US', currency: 'USD', current: { currency: 'USD', amount: '59.99' } },
    GB: { territory: 'GB', currency: 'GBP', current: { currency: 'GBP', amount: '49.99' } },
    JP: { territory: 'JP', currency: 'JPY', current: { currency: 'JPY', amount: '9800' }, availability: 'NO_NEW_SUBSCRIBERS' },
  },
};

function plan(edit: Partial<PlayOfferEditInput['edit']>, over: Partial<PlayOfferEditInput> = {}) {
  return planPlayOfferEdit({
    app,
    product,
    billingPeriod: 'P1Y',
    base,
    existing: [store(offerState())],
    edit: { key: 'winback', ...edit },
    regionsVersion: '2025/03',
    createdAt,
    ...over,
  });
}

const theOp = (p: ReturnType<typeof plan>) => p.changeSet.ops[0] as PlayOfferOp;

describe('planning an edit of an existing Play offer', () => {
  it('re-prices with fixed prices: updateOfferPrices with before = what Play holds, hash over the plan', () => {
    const p = plan({ phases: [{ type: 'fixed', prices: { US: '19.99', GB: '24.99' } }] });
    expect(p.entries[0]).toMatchObject({ action: 'updatePrices', opId: 'op-0001', refusals: [] });
    const op = theOp(p);
    expect(op).toMatchObject({ kind: 'updateOfferPrices', regionsVersion: '2025/03', before: offerState() });
    expect(op.after!.phases[0].regions.US).toEqual({ type: 'price', currency: 'USD', amount: '19.99' });
    expect(op.after!.phases[0].regions.GB).toEqual({ type: 'price', currency: 'GBP', amount: '24.99' });
    expect(p.entries[0].play!.changes).toEqual([{ region: 'US', phase: 1, before: { type: 'price', currency: 'USD', amount: '29.99' }, after: { type: 'price', currency: 'USD', amount: '19.99' } }]);
    expect(p.hash).toBe(changeSetHash(p.changeSet));
    expect(parseChangeSet(JSON.parse(JSON.stringify(p.changeSet))).ops).toHaveLength(1);
  });

  it('prices a percent-of-current phase with the snapped Play prices, and gives the targets to snap', () => {
    const targets = playOfferEditTargets(offerState(), { key: 'winback', phases: [{ type: 'percentOfCurrent', percent: '40', snap: 'nearest' }] }, 'P1Y', base);
    expect(targets).toEqual([{ GB: { currency: 'GBP', amount: '19.996' }, US: { currency: 'USD', amount: '23.996' } }]);
    const p = plan(
      { phases: [{ type: 'percentOfCurrent', percent: '40', snap: 'nearest' }] },
      { snapped: [{ resolved: { US: { currency: 'USD', amount: '23.99' }, GB: { currency: 'GBP', amount: '19.99' } }, unresolved: {} }] }
    );
    expect(theOp(p).after!.phases[0].regions).toEqual({ US: { type: 'price', currency: 'USD', amount: '23.99' }, GB: { type: 'price', currency: 'GBP', amount: '19.99' } });
    expect(p.entries[0].play!.rows.map((r) => [r.region, r.phase, r.offerPrice])).toEqual([
      ['GB', 1, '19.99'],
      ['US', 1, '23.99'],
    ]);
  });

  it('switches to a relative discount (estimated prices) and warns that Play works the price out', () => {
    const p = plan({ phases: [{ type: 'play.relativeDiscount', fraction: '0.5' }] });
    expect(theOp(p).after!.phases[0].regions.US).toEqual({ type: 'relativeDiscount', fraction: '0.5' });
    const us = p.entries[0].play!.rows.find((r) => r.region === 'US')!;
    expect(us).toMatchObject({ estimated: true, offerPrice: '30' });
    expect(p.entries[0].warnings.some((w) => w.includes('estimates'))).toBe(true);
  });

  it('never skips a price that is not below the base or below the store minimum: priced with a warning', () => {
    const p = plan({ phases: [{ type: 'fixed', prices: { US: '99.99', GB: '0.01' } }] });
    const after = theOp(p).after!.phases[0].regions;
    expect(after.US).toEqual({ type: 'price', currency: 'USD', amount: '59.98' });
    expect(after.GB).toMatchObject({ type: 'price', currency: 'GBP' });
    const codes = p.entries[0].play!.rows.flatMap((r) => r.flags.map((f) => f.code));
    expect(codes).toContain('NOT_BELOW_CURRENT');
    expect(codes).toContain('RAISED_TO_STORE_MINIMUM');
    expect(p.changeSet.skipped ?? []).toEqual([]);
  });

  it('adds a base plan region (following its availability) when every phase prices it', () => {
    const p = plan({ addRegions: ['JP'], phases: [{ type: 'fixed', prices: { US: '29.99', GB: '24.99', JP: '4900' } }] });
    const op = theOp(p);
    expect(op.kind).toBe('updateOfferPrices');
    expect(op.after!.regions.JP).toEqual({ newSubscriberAvailability: false });
    expect(op.after!.phases[0].regions.JP).toEqual({ type: 'price', currency: 'JPY', amount: '4900' });
    expect(p.entries[0].warnings.some((w) => w.startsWith('JP: the base plan is closed to new subscribers'))).toBe(true);
  });

  it('refuses an added region a phase keeps (no price), one outside the base plan, and one already there', () => {
    expect(plan({ addRegions: ['JP'] }).entries[0].refusals[0]).toMatchObject({ code: 'NO_PRICES' });
    expect(plan({ addRegions: ['FR'], phases: [{ type: 'play.relativeDiscount', fraction: '0.5' }] }).entries[0].refusals[0]).toMatchObject({ code: 'MISSING_SETTINGS', message: expect.stringContaining('FR is not a region of the base plan') });
    expect(plan({ addRegions: ['US'], phases: [{ type: 'play.relativeDiscount', fraction: '0.5' }] }).entries[0].refusals[0]).toMatchObject({ code: 'MISSING_SETTINGS' });
    // A fixed price for a region the offer doesn't have and the edit doesn't add
    expect(plan({ phases: [{ type: 'fixed', prices: { JP: '4900' } }] }).entries[0].refusals[0]).toMatchObject({ code: 'MISSING_SETTINGS' });
  });

  it('keeps phase terms: another phase count is TERMS_IMMUTABLE; a free phase stays free and a priced one priced', () => {
    const p = plan({ phases: [{ type: 'keep' }, { type: 'keep' }] });
    expect(p.entries[0]).toMatchObject({ action: 'refused', refusals: [{ code: 'TERMS_IMMUTABLE' }] });
    expect(p.changeSet.ops).toEqual([]);
    expect(plan({ phases: [{ type: 'free' }] }).entries[0].refusals[0].code).toBe('UNSUPPORTED_PRICING');
    const trial = offerState({
      phases: [
        { duration: 'P1W', recurrenceCount: 1, regions: { US: { type: 'free' }, GB: { type: 'free' } } },
        { duration: 'P1Y', recurrenceCount: 1, regions: { US: { type: 'price', currency: 'USD', amount: '29.99' }, GB: { type: 'price', currency: 'GBP', amount: '24.99' } } },
      ],
    });
    const existing = [store(trial)];
    expect(plan({ phases: [{ type: 'fixed', prices: { US: '1' } }, { type: 'keep' }] }, { existing }).entries[0].refusals[0].code).toBe('UNSUPPORTED_PRICING');
    // Two phases: the free one gets the added region free, the paid one a price
    const ok = plan({ addRegions: ['JP'], phases: [{ type: 'free' }, { type: 'fixed', prices: { JP: '4900' } }] }, { existing });
    expect(theOp(ok).after!.phases.map((ph) => ph.regions.JP)).toEqual([{ type: 'free' }, { type: 'price', currency: 'JPY', amount: '4900' }]);
    expect(theOp(ok).after!.phases[1].regions.US).toEqual({ type: 'price', currency: 'USD', amount: '29.99' });
  });

  it('changes tags, eligibility and times with updateOffer; tag removal needs consent', () => {
    const refused = plan({ tags: [] });
    expect(refused.entries[0].refusals[0]).toMatchObject({ code: 'TAG_REMOVAL', message: expect.stringContaining('allowTagRemoval') });
    const p = plan({ tags: ['promo'], allowTagRemoval: true, targeting: { type: 'acquisition', scope: 'thisSubscription' }, endTime: '2030-06-01T00:00:00Z' });
    const op = theOp(p);
    expect(op.kind).toBe('updateOffer');
    expect(op.after).toMatchObject({ tags: ['promo'], targeting: { type: 'acquisition', scope: 'thisSubscription' }, endTime: '2030-06-01T00:00:00Z' });
    expect(op.after!.phases).toEqual(offerState().phases);
    expect(p.entries[0].play!.tagChanges).toEqual({ added: ['promo'], removed: ['rc-customer-center'] });
    expect(p.entries[0].play!.eligibilityChange).toBeDefined();
    expect(p.entries[0].play!.timeChanges).toEqual(['endTime: none -> 2030-06-01T00:00:00Z']);
  });

  it('refuses an end time already past, and plans nothing when nothing changes', () => {
    expect(plan({ endTime: '2029-01-01T00:00:00Z' }).entries[0].refusals[0].code).toBe('INVALID_SCHEDULE');
    const same = plan({ phases: [{ type: 'fixed', prices: { US: '29.99' } }] });
    expect(same.entries[0].action).toBe('none');
    expect(same.changeSet.ops).toEqual([]);
  });

  it('refuses an unreadable offer and one that is not there; never writes them', () => {
    const unreadable = plan({ tags: ['x'] }, { existing: [store(offerState(), ['phase 1: region FR priced two ways'])] });
    expect(unreadable.entries[0].refusals[0]).toMatchObject({ code: 'OFFER_UNREADABLE', message: expect.stringContaining('FR priced two ways') });
    expect(unreadable.changeSet.ops).toEqual([]);
    expect(plan({}, { existing: [] }).entries[0].refusals[0].code).toBe('OFFER_UNREADABLE');
  });

  it('gives a region Play moved to a new currency a converted price, and refuses an edit that leaves it in the old one', () => {
    const moved: ProductPriceState = {
      ...base,
      territories: { ...base.territories, AR: { territory: 'AR', currency: 'USD', current: { currency: 'ARS', amount: '9999' } } },
    };
    const arOffer = offerState({
      phases: [{ duration: 'P1Y', recurrenceCount: 1, regions: { ...offerState().phases[0].regions, AR: { type: 'price', currency: 'ARS', amount: '4999' } } }],
      regions: { ...offerState().regions, AR: { newSubscriberAvailability: true } },
    });
    const existing = [store(arOffer)];
    const stale = plan({ tags: ['rc-customer-center', 'promo'] }, { base: moved, existing });
    expect(stale.entries[0].refusals[0]).toMatchObject({ code: 'REGION_CURRENCY_CHANGED', message: expect.stringContaining('Re-price AR in this edit') });
    const fixed = plan({ phases: [{ type: 'play.relativeDiscount', fraction: '0.5' }] }, { base: moved, existing });
    expect(theOp(fixed).after!.phases[0].regions.AR).toEqual({ type: 'relativeDiscount', fraction: '0.5' });
  });
});

describe('editing a Play offer phase priced by a strategy (PRI-257)', () => {
  const direct = { type: 'strategy', strategy: 'direct', base: { territory: 'GB', amount: '20' }, exchangeRates: { GBP: '0.8' } } as const;

  it('targets each region from the strategy and prices it at Play\'s price, with the strategy summary and per-region details', () => {
    const edit = { key: 'winback', phases: [direct] };
    const [targets] = playOfferEditTargets(offerState(), edit, 'P1Y', base, undefined, { now: new Date(createdAt) });
    // GB 20 -> 19.99; US 20 / 0.8 = 25 -> 24.99 (Play's default rounding nearest-99)
    expect(targets).toEqual({ GB: { currency: 'GBP', amount: '19.99' }, US: { currency: 'USD', amount: '24.99' } });
    const p = plan({ phases: [direct] }, { snapped: [{ resolved: targets!, unresolved: {} }] });
    expect(p.entries[0].action).toBe('updatePrices');
    expect(theOp(p).after!.phases[0].regions).toMatchObject({ GB: { type: 'price', amount: '19.99' }, US: { type: 'price', amount: '24.99' } });
    expect(p.entries[0].strategy).toMatchObject({
      strategy: 'direct',
      base: { territory: 'GB', amount: '20' },
      territories: {
        GB: { multiplier: '1', source: 'direct' },
        US: { multiplier: '1', source: 'direct', exchangeRate: '1', exchangeRateSource: 'spec' },
      },
    });
    expect(p.entries[0].warnings.some((w) => /Priced by the direct strategy from GB 20/.test(w))).toBe(true);
    expect(p.entries[0].warnings.some((w) => /Play has no price ladder/.test(w))).toBe(true);
  });

  it('keeps a region the strategy cannot price at its offer price, with the reason (never 1.0)', () => {
    const odd: ProductPriceState = { ...base, territories: { ...base.territories, US: { territory: 'US', currency: 'XXX', current: { currency: 'XXX', amount: '9' } } } };
    const edit = { key: 'winback', phases: [direct] };
    const [targets] = playOfferEditTargets(offerState(), edit, 'P1Y', odd, undefined, { now: new Date(createdAt) });
    expect(Object.keys(targets!)).toEqual(['GB']);
    const p = plan({ phases: [direct] }, { base: odd, snapped: [{ resolved: targets!, unresolved: {} }] });
    expect(p.changeSet.skipped).toEqual([expect.objectContaining({ territory: 'US', offerKey: 'winback' })]);
    expect(p.entries[0].warnings.some((w) => /^US: keeps its current price/.test(w))).toBe(true);
  });
});
