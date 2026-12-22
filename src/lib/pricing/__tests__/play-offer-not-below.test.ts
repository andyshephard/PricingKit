// A fixed or percent-of-current Play offer price that is not below the base
// price over the phase is never skipped (board decision on PRI-227, following
// PRI-206): the region takes the highest Play price below the prorated base
// (one minor unit under it, at least Google Play's minimum there) with a
// warning, or, when there is none, the price as given with a warning.
import { describe, it, expect } from 'vitest';
import { derivePlayPhasePrices, planPlayOfferSync, type PlayOfferState, type ProductPriceState, type ProductRef, type StoreOffer } from '..';

const product: ProductRef = { platform: 'google', type: 'subscription', productId: 'com.example.pro', basePlanId: 'annual' };
const app = { packageName: 'com.example.app' };
const year = { duration: 'P1Y', recurrenceCount: 1 };

function base(territories: Record<string, [currency: string, amount: string]>): ProductPriceState {
  return {
    product,
    capturedAt: '2030-01-01T00:00:00Z',
    territories: Object.fromEntries(Object.entries(territories).map(([t, [currency, amount]]) => [t, { territory: t, currency, current: { currency, amount } }])),
  };
}

const codes = (row: { flags: Array<{ code: string }> }) => row.flags.map((f) => f.code);

describe('Play offer prices not below the base price', () => {
  it('prices a fixed region at the highest Play price below the base over the phase, with a warning', () => {
    const rows = derivePlayPhasePrices({ pricing: { type: 'fixed', prices: { GB: '59.99', JP: '9800' } }, phase: year, billingPeriod: 'P1Y', base: base({ GB: ['GBP', '49.99'], JP: ['JPY', '9800'] }), territories: 'all' });
    const gb = rows.find((r) => r.region === 'GB')!;
    expect(gb).toMatchObject({ ok: true, offerPrice: '49.98', config: { type: 'price', currency: 'GBP', amount: '49.98' }, discount: '0.01' });
    expect(gb.flags).toEqual([
      { code: 'NOT_BELOW_CURRENT', severity: 'warning', message: '59.99 GBP is not below the base price over the phase (49.99 GBP); used 49.98 GBP, the highest Play price below it' },
    ]);
    // Zero-decimal currency: one yen below
    expect(rows.find((r) => r.region === 'JP')).toMatchObject({ ok: true, offerPrice: '9799', config: { amount: '9799' } });
  });

  it('rounds a prorated base that is not a whole amount down, staying strictly below it', () => {
    // A 1-month phase on a 10.00 annual plan: 0.8333... over the phase
    const rows = derivePlayPhasePrices({ pricing: { type: 'fixed', prices: { US: '0.9' } }, phase: { duration: 'P1M', recurrenceCount: 1 }, billingPeriod: 'P1Y', base: base({ US: ['USD', '10'] }), territories: 'all' });
    expect(rows[0]).toMatchObject({ ok: true, offerPrice: '0.83', config: { amount: '0.83' } });
    expect(codes(rows[0])).toEqual(['NOT_BELOW_CURRENT']);
  });

  it("uses the highest Play price below the base for a percent-of-current region Play priced at the base, deviation against the price used", () => {
    const rows = derivePlayPhasePrices({
      pricing: { type: 'percentOfCurrent', percent: '99', snap: 'nearest' },
      phase: year,
      billingPeriod: 'P1Y',
      base: base({ US: ['USD', '9.99'] }),
      territories: 'all',
      snapped: { resolved: { US: { currency: 'USD', amount: '9.99' } }, unresolved: {} },
    });
    expect(rows[0]).toMatchObject({ ok: true, exactTarget: '9.8901', offerPrice: '9.98', config: { type: 'price', currency: 'USD', amount: '9.98' }, deviation: '0.0899' });
    expect(rows[0].flags).toEqual([
      {
        code: 'NOT_BELOW_CURRENT',
        severity: 'warning',
        message: "Play's price for the target 9.8901 USD, 9.99, is not below the base price over the phase (9.99 USD); used 9.98 USD, the highest Play price below it",
      },
    ]);
  });

  it("writes the price with a warning when no Play price is below the base (Google Play's minimum isn't)", () => {
    // US minimum USD 0.05: nothing from 0.05 up is below a 0.05 base
    const rows = derivePlayPhasePrices({ pricing: { type: 'fixed', prices: { US: '0.01' } }, phase: year, billingPeriod: 'P1Y', base: base({ US: ['USD', '0.05'] }), territories: 'all' });
    expect(rows[0]).toMatchObject({ ok: true, offerPrice: '0.05', config: { type: 'price', currency: 'USD', amount: '0.05' } });
    expect(codes(rows[0])).toEqual(['RAISED_TO_STORE_MINIMUM', 'NOT_BELOW_CURRENT']);
    expect(rows[0].flags[1]).toEqual({
      code: 'NOT_BELOW_CURRENT',
      severity: 'warning',
      message: "0.01 USD, raised to Google Play's minimum 0.05 USD, is not below the base price over the phase (0.05 USD), and no Play price is (Google Play's minimum there is USD 0.05); used 0.05 USD, which Play may refuse",
    });
    // No range known and a base of one minor unit: nothing above zero is below it
    const tiny = derivePlayPhasePrices({ pricing: { type: 'fixed', prices: { XX: '0.02' } }, phase: year, billingPeriod: 'P1Y', base: base({ XX: ['USD', '0.01'] }), territories: 'all' });
    expect(tiny[0]).toMatchObject({ ok: true, offerPrice: '0.02' });
    expect(tiny[0].flags).toEqual([
      { code: 'NOT_BELOW_CURRENT', severity: 'warning', message: '0.02 USD is not below the base price over the phase (0.01 USD), and no Play price is; used 0.02 USD, which Play may refuse' },
    ]);
  });

  it('drops the above-maximum warning when the price is lowered below a base under the maximum (PRI-244)', () => {
    // US maximum USD 999.99: 1500 asked for, base 49.99, so 49.98 is written and is within range
    const rows = derivePlayPhasePrices({ pricing: { type: 'fixed', prices: { US: '1500' } }, phase: year, billingPeriod: 'P1Y', base: base({ US: ['USD', '49.99'] }), territories: 'all' });
    expect(rows[0]).toMatchObject({ ok: true, offerPrice: '49.98', config: { amount: '49.98' } });
    expect(rows[0].flags).toEqual([
      { code: 'NOT_BELOW_CURRENT', severity: 'warning', message: '1500 USD is not below the base price over the phase (49.99 USD); used 49.98 USD, the highest Play price below it' },
    ]);
    // Percent of current: Play's price above the maximum, base under it
    const pct = derivePlayPhasePrices({
      pricing: { type: 'percentOfCurrent', percent: '99', snap: 'nearest' },
      phase: year,
      billingPeriod: 'P1Y',
      base: base({ US: ['USD', '900'] }),
      territories: 'all',
      snapped: { resolved: { US: { currency: 'USD', amount: '1200' } }, unresolved: {} },
    });
    expect(pct[0]).toMatchObject({ ok: true, offerPrice: '899.99' });
    expect(codes(pct[0])).toEqual(['NOT_BELOW_CURRENT']);
  });

  it('keeps the above-maximum warning, naming the price written, when the price under the base is still above the maximum (PRI-244)', () => {
    const rows = derivePlayPhasePrices({ pricing: { type: 'fixed', prices: { US: '2500' } }, phase: year, billingPeriod: 'P1Y', base: base({ US: ['USD', '1999.99'] }), territories: 'all' });
    expect(rows[0]).toMatchObject({ ok: true, offerPrice: '1999.98' });
    expect(codes(rows[0])).toEqual(['NOT_BELOW_CURRENT', 'ABOVE_STORE_MAXIMUM']);
    expect(rows[0].flags[1].message).toMatch(/^USD 1999\.98 is above Google Play's listed maximum of USD 999\.99/);
  });

  it('names the amount the rule asked for when it was first raised to the minimum (PRI-244)', () => {
    const rows = derivePlayPhasePrices({ pricing: { type: 'fixed', prices: { US: '0.01' } }, phase: year, billingPeriod: 'P1Y', base: base({ US: ['USD', '0.05'] }), territories: 'all' });
    expect(rows[0].flags[1].message).toBe(
      "0.01 USD, raised to Google Play's minimum 0.05 USD, is not below the base price over the phase (0.05 USD), and no Play price is (Google Play's minimum there is USD 0.05); used 0.05 USD, which Play may refuse",
    );
    const pct = derivePlayPhasePrices({
      pricing: { type: 'percentOfCurrent', percent: '50', snap: 'nearest' },
      phase: year,
      billingPeriod: 'P1Y',
      base: base({ US: ['USD', '0.05'] }),
      territories: 'all',
      snapped: { resolved: { US: { currency: 'USD', amount: '0.03' } }, unresolved: {} },
    });
    expect(pct[0].flags[1].message).toMatch(/^Play's price for the target 0\.025 USD, 0\.03, raised to Google Play's minimum 0\.05 USD, is not below/);
  });

  it('sync re-writes a fixed region the base dropped under, at the highest Play price below it, instead of skipping it', () => {
    const offer: PlayOfferState = {
      kind: 'play.offer',
      key: 'annual-fixed',
      state: 'ACTIVE',
      phases: [{ duration: 'P1Y', recurrenceCount: 1, regions: { US: { type: 'price', currency: 'USD', amount: '39.99' } } }],
      targeting: { type: 'developerDetermined' },
      tags: [],
      regions: { US: { newSubscriberAvailability: true } },
    };
    const stored: StoreOffer = {
      kind: 'play.offer',
      storeId: 'com.example.pro/annual/annual-fixed',
      key: 'annual-fixed',
      mode: null,
      duration: null,
      prices: {},
      play: { productId: 'com.example.pro', basePlanId: 'annual', offer },
    };
    const plan = planPlayOfferSync({
      app,
      rules: [{ product, kind: 'play.offer', key: 'annual-fixed', pricing: { type: 'fixed', prices: { US: '39.99' } }, syncWithBase: true }],
      products: [{ product, billingPeriod: 'P1Y', base: base({ US: ['USD', '35.99'] }), offers: [stored] }],
      regionsVersion: '2025/03',
    });
    expect(plan.changeSet.skipped ?? []).toEqual([]);
    expect(plan.changeSet.ops).toHaveLength(1);
    expect((plan.changeSet.ops[0] as { after: PlayOfferState }).after.phases[0].regions.US).toEqual({ type: 'price', currency: 'USD', amount: '35.98' });
    expect(plan.entries[0].warnings.join('\n')).toMatch(/US: 39\.99 USD is not below the base price over the phase \(35\.99 USD\); used 35\.98 USD/);
  });
});
