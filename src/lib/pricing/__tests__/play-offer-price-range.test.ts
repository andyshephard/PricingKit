// Google Play's published price ranges applied to offer phase prices (board
// decision on PRI-190): fixed prices, percent-of-current results and the
// result of an absolute discount below the region's minimum are raised to it
// (RAISED_TO_STORE_MINIMUM), above the maximum they stay (ABOVE_STORE_MAXIMUM);
// another currency, a region without a range, relative discounts and free
// phases are not checked.
import { describe, it, expect } from 'vitest';
import {
  derivePlayPhasePrices,
  planPlayOfferChanges,
  planPlayOfferSync,
  playRuleKey,
  type OfferSpec,
  type PlayOfferOp,
  type PlayOfferState,
  type ProductPriceState,
  type ProductRef,
  type StoreOffer,
} from '..';

const product: ProductRef = { platform: 'google', type: 'subscription', productId: 'com.example.pro', basePlanId: 'annual' };
const app = { packageName: 'com.example.app' };
const phase = { duration: 'P1Y', recurrenceCount: 1 };

function base(territories: Record<string, [currency: string, amount: string]>): ProductPriceState {
  return {
    product,
    capturedAt: '2030-01-01T00:00:00Z',
    territories: Object.fromEntries(Object.entries(territories).map(([t, [currency, amount]]) => [t, { territory: t, currency, current: { currency, amount } }])),
  };
}

const codes = (row: { flags: Array<{ code: string }> }) => row.flags.map((f) => f.code);

describe('offer phase prices against Google Play price ranges', () => {
  it('raises a fixed price below the minimum to it, with a warning, and keeps one above the maximum', () => {
    // US: USD 0.05 - 999.99
    const rows = derivePlayPhasePrices({ pricing: { type: 'fixed', prices: { US: '0.01' } }, phase, billingPeriod: 'P1Y', base: base({ US: ['USD', '59.99'] }), territories: 'all' });
    expect(rows[0]).toMatchObject({ ok: true, offerPrice: '0.05', config: { type: 'price', currency: 'USD', amount: '0.05' }, discount: '59.94' });
    expect(rows[0].flags).toEqual([{ code: 'RAISED_TO_STORE_MINIMUM', severity: 'warning', message: expect.stringMatching(/USD 0\.01 is below Google Play's minimum of USD 0\.05 there; raised to USD 0\.05/) }]);

    const high = derivePlayPhasePrices({ pricing: { type: 'fixed', prices: { US: '1500' } }, phase, billingPeriod: 'P1Y', base: base({ US: ['USD', '1999.99'] }), territories: 'all' });
    expect(high[0]).toMatchObject({ ok: true, offerPrice: '1500', config: { type: 'price', amount: '1500' } });
    expect(codes(high[0])).toEqual(['ABOVE_STORE_MAXIMUM']);
  });

  it('raises a percent-of-current result and measures its deviation from the raised price', () => {
    const rows = derivePlayPhasePrices({
      pricing: { type: 'percentOfCurrent', percent: '5', snap: 'nearest' },
      phase,
      billingPeriod: 'P1Y',
      base: base({ US: ['USD', '0.99'] }),
      territories: 'all',
      snapped: { resolved: { US: { currency: 'USD', amount: '0.04' } }, unresolved: {} },
    });
    expect(rows[0]).toMatchObject({ ok: true, exactTarget: '0.0495', offerPrice: '0.05', config: { type: 'price', amount: '0.05' }, deviation: '0.0005' });
    expect(codes(rows[0])).toEqual(['RAISED_TO_STORE_MINIMUM']);
  });

  it("lowers an absolute discount so the price Play works out is the minimum", () => {
    const rows = derivePlayPhasePrices({ pricing: { type: 'play.absoluteDiscount', amounts: { US: '0.98', JP: '95' } }, phase, billingPeriod: 'P1Y', base: base({ US: ['USD', '0.99'], JP: ['JPY', '100'] }), territories: 'all' });
    const us = rows.find((r) => r.region === 'US')!;
    expect(us).toMatchObject({ ok: true, offerPrice: '0.05', config: { type: 'absoluteDiscount', currency: 'USD', amount: '0.94' } });
    expect(us.flags).toEqual([{ code: 'RAISED_TO_STORE_MINIMUM', severity: 'warning', message: expect.stringMatching(/USD 0\.01 .*below Google Play's minimum of USD 0\.05.*USD 0\.94 off instead of USD 0\.98/) }]);
    // JP: JPY 7 minimum
    expect(rows.find((r) => r.region === 'JP')).toMatchObject({ ok: true, offerPrice: '7', config: { amount: '93' } });
  });

  it('warns on a fixed price whose minimum is not below the base (PRI-227: written), and refuses that amount off', () => {
    const fixed = derivePlayPhasePrices({ pricing: { type: 'fixed', prices: { US: '0.01' } }, phase, billingPeriod: 'P1Y', base: base({ US: ['USD', '0.05'] }), territories: 'all' });
    expect(fixed[0]).toMatchObject({ ok: true, offerPrice: '0.05' });
    expect(codes(fixed[0])).toEqual(['RAISED_TO_STORE_MINIMUM', 'NOT_BELOW_CURRENT']);
    const absolute = derivePlayPhasePrices({ pricing: { type: 'play.absoluteDiscount', amounts: { US: '0.04' } }, phase, billingPeriod: 'P1Y', base: base({ US: ['USD', '0.05'] }), territories: 'all' });
    expect(absolute[0].ok).toBe(false);
    expect(codes(absolute[0])).toContain('NOT_BELOW_CURRENT');
  });

  it('leaves other currencies, regions without a range, relative discounts and free phases alone', () => {
    // US billed in EUR (not the table's currency), XX not in the table
    const fixed = derivePlayPhasePrices({ pricing: { type: 'fixed', prices: { US: '0.01', XX: '0.01' } }, phase, billingPeriod: 'P1Y', base: base({ US: ['EUR', '9.99'], XX: ['USD', '9.99'] }), territories: 'all' });
    expect(fixed.map((r) => [r.region, r.offerPrice, codes(r)])).toEqual([
      ['US', '0.01', []],
      ['XX', '0.01', []],
    ]);
    const relative = derivePlayPhasePrices({ pricing: { type: 'play.relativeDiscount', fraction: '0.5' }, phase, billingPeriod: 'P1Y', base: base({ US: ['USD', '0.06'] }), territories: 'all' });
    expect(relative[0]).toMatchObject({ ok: true, offerPrice: '0.03', config: { type: 'relativeDiscount', fraction: '0.5' } });
    expect(codes(relative[0])).toEqual([]);
    const free = derivePlayPhasePrices({ pricing: { type: 'free' }, phase, billingPeriod: 'P1Y', base: base({ US: ['USD', '0.06'] }), territories: 'all' });
    expect(codes(free[0])).toEqual([]);
  });

  it('plans the raised price, so the op sends what the plan shows', () => {
    const spec: OfferSpec = {
      id: 'penny',
      kind: 'play.offer',
      productRef: product,
      mode: 'PAY_UP_FRONT',
      duration: 'P1Y',
      pricing: { type: 'fixed', prices: { US: '0.01', GB: '9.99' } },
      eligibility: { type: 'play.targeting', rule: { type: 'developerDetermined' } },
      territories: 'all',
      syncWithBase: false,
    };
    const plan = planPlayOfferChanges({ app, inputs: [{ spec, billingPeriod: 'P1Y', base: base({ US: ['USD', '59.99'], GB: ['GBP', '49.99'] }), existing: [], regionsVersion: '2025/03' }], createdAt: '2030-01-01T00:00:00Z' });
    const op = plan.changeSet.ops[0] as PlayOfferOp;
    expect(op.after!.phases[0].regions).toEqual({ GB: { type: 'price', currency: 'GBP', amount: '9.99' }, US: { type: 'price', currency: 'USD', amount: '0.05' } });
    expect(plan.entries[0].warnings).toContainEqual(expect.stringMatching(/^US: USD 0\.01 is below Google Play's minimum/));
    expect(plan.changeSet.warnings?.some((w) => /RAISED|minimum/.test(w.message))).toBe(true);
    expect(plan.changeSet.skipped ?? []).toEqual([]);
  });

  it('sync patches a fixed price below the minimum to it, and is in step once it is there', () => {
    const offerAt = (amount: string): PlayOfferState => ({
      kind: 'play.offer',
      key: 'penny',
      state: 'ACTIVE',
      phases: [{ duration: 'P1Y', recurrenceCount: 1, regions: { US: { type: 'price', currency: 'USD', amount } } }],
      targeting: { type: 'developerDetermined' },
      tags: [],
      regions: { US: { newSubscriberAvailability: true } },
    });
    const store = (s: PlayOfferState): StoreOffer => ({ kind: 'play.offer', storeId: `com.example.pro/annual/${s.key}`, key: s.key, mode: null, duration: null, prices: {}, play: { productId: 'com.example.pro', basePlanId: 'annual', offer: s } });
    const rule = { product, kind: 'play.offer' as const, key: 'penny', pricing: { type: 'fixed' as const, prices: { US: '0.01' } }, syncWithBase: true };
    const sync = (offer: PlayOfferState) =>
      planPlayOfferSync({ app, rules: [rule], products: [{ product, billingPeriod: 'P1Y', base: base({ US: ['USD', '59.99'] }), offers: [store(offer)] }], regionsVersion: '2025/03' });
    const plan = sync(offerAt('0.01'));
    expect(plan.changeSet.ops).toHaveLength(1);
    expect((plan.changeSet.ops[0] as PlayOfferOp).after!.phases[0].regions.US).toEqual({ type: 'price', currency: 'USD', amount: '0.05' });
    expect(plan.entries[0].warnings.join('\n')).toMatch(/US: USD 0\.01 is below Google Play's minimum/);
    expect(sync(offerAt('0.05')).changeSet.ops).toEqual([]);
  });

  it('sync re-derives a percent-of-current result below the minimum to it', () => {
    const offer: PlayOfferState = {
      kind: 'play.offer',
      key: 'pct',
      state: 'ACTIVE',
      phases: [{ duration: 'P1Y', recurrenceCount: 1, regions: { US: { type: 'price', currency: 'USD', amount: '0.04' } } }],
      targeting: { type: 'developerDetermined' },
      tags: [],
      regions: { US: { newSubscriberAvailability: true } },
    };
    const rule = { product, kind: 'play.offer' as const, key: 'pct', pricing: { type: 'percentOfCurrent' as const, percent: '5', snap: 'nearest' as const }, syncWithBase: true };
    const plan = planPlayOfferSync({
      app,
      rules: [rule],
      products: [{ product, billingPeriod: 'P1Y', base: base({ US: ['USD', '0.99'] }), offers: [{ kind: 'play.offer', storeId: 'com.example.pro/annual/pct', key: 'pct', mode: null, duration: null, prices: {}, play: { productId: 'com.example.pro', basePlanId: 'annual', offer } }] }],
      snaps: { [playRuleKey(rule)]: { resolved: { US: { currency: 'USD', amount: '0.04' } }, unresolved: {} } },
      regionsVersion: '2025/03',
    });
    expect((plan.changeSet.ops[0] as PlayOfferOp).after!.phases[0].regions.US).toEqual({ type: 'price', currency: 'USD', amount: '0.05' });
  });
});
