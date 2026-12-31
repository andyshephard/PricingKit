import { describe, it, expect } from 'vitest';
import {
  InvalidOfferSpecError,
  parseOfferSpec,
  specTargets,
  strategyOfferTargets,
  type OfferSpec,
  type ProductPriceState,
  type StrategyOfferRule,
} from '@/lib/pricing';

const appleSub = { platform: 'apple', type: 'subscription', id: '9000000001' } as const;
const playPlan = { platform: 'google', type: 'subscription', productId: 'pro', basePlanId: 'annual' } as const;

const state = (product: ProductPriceState['product']): ProductPriceState => ({
  product,
  capturedAt: '2030-01-01T00:00:00Z',
  territories: {
    GB: { territory: 'GB', currency: 'GBP', current: { currency: 'GBP', amount: '9.99' } },
    US: { territory: 'US', currency: 'USD', current: { currency: 'USD', amount: '11.99' } },
    JP: { territory: 'JP', currency: 'JPY', current: { currency: 'JPY', amount: '1600' } },
    IN: { territory: 'IN', currency: 'INR', current: { currency: 'INR', amount: '499' } },
  },
});

const rule = (extra: Partial<StrategyOfferRule> = {}): StrategyOfferRule => ({ type: 'strategy', strategy: 'ppp', base: { territory: 'GB', amount: '4.99' }, ...extra });
const now = new Date('2030-01-01T00:00:00Z');

const promo = (pricing: unknown): unknown => ({
  id: 'example_strategy',
  productRef: appleSub,
  kind: 'apple.promo',
  mode: 'PAY_UP_FRONT',
  duration: 'P1Y',
  periods: 1,
  pricing,
  eligibility: { type: 'apple.developerDetermined' },
  territories: 'all',
  syncWithBase: false,
});

function problems(input: unknown): string[] {
  try {
    parseOfferSpec(input);
    return [];
  } catch (error) {
    if (error instanceof InvalidOfferSpecError) return error.problems;
    throw error;
  }
}

describe('offer strategy pricing: parsing', () => {
  it('accepts a strategy rule with the spec fields and normalises amounts', () => {
    const spec = parseOfferSpec(promo({ type: 'strategy', strategy: 'custom', base: { territory: 'GB', amount: '4.990' }, multipliers: { US: '1.2' }, rounding: 'nearest-99', snap: 'floor' })) as OfferSpec;
    expect(spec.pricing).toEqual({ type: 'strategy', strategy: 'custom', base: { territory: 'GB', amount: '4.99' }, multipliers: { US: '1.2' }, rounding: 'nearest-99', snap: 'floor' });
  });

  it('refuses what a spec strategy target refuses', () => {
    expect(problems(promo({ type: 'strategy', strategy: 'custom', base: { territory: 'GB', amount: '4.99' } })).join('\n')).toMatch(/custom strategy needs "multipliers"/);
    expect(problems(promo({ type: 'strategy', strategy: 'ppp', base: { territory: 'GB', amount: '4.99' }, multipliers: { US: '1' } })).join('\n')).toMatch(/custom strategy only/);
    expect(problems(promo({ type: 'strategy', strategy: 'bigmac', base: { territory: 'GB', amount: '4.99' }, pppStaleness: { mode: 'cap' } })).join('\n')).toMatch(/pppStaleness goes with/);
    expect(problems(promo({ type: 'strategy', strategy: 'ppp', base: { territory: 'GB', amount: '0' } })).join('\n')).toMatch(/above 0/);
    expect(problems(promo({ type: 'strategy', strategy: 'ppp', base: { amount: '4.99' } })).join('\n')).toMatch(/base\.territory/);
    // The strategy maths runs in floating point: the base is capped (as the bulk route caps a fixed price)
    expect(problems(promo({ type: 'strategy', strategy: 'ppp', base: { territory: 'GB', amount: '10000000000000000000000' } })).join('\n')).toMatch(/at most 1000000000/);
    expect(problems(promo({ type: 'strategy', strategy: 'ppp', base: { territory: 'GB', amount: '1000000000' } }))).toEqual([]);
    // ... and so are its exchange rates (PRI-272)
    expect(problems(promo({ type: 'strategy', strategy: 'ppp', base: { territory: 'GB', amount: '4.99' }, exchangeRates: { GBP: '0.000001', JPY: '1000000000' } }))).toEqual([]);
    expect(problems(promo({ type: 'strategy', strategy: 'ppp', base: { territory: 'GB', amount: '4.99' }, exchangeRates: { JPY: '1e30' } })).length).toBeGreaterThan(0);
    expect(problems(promo({ type: 'strategy', strategy: 'ppp', base: { territory: 'GB', amount: '4.99' }, exchangeRates: { JPY: '10000000000' } })).join('\n')).toMatch(/must be from 0\.000001 to 1000000000/);
    expect(problems(promo({ type: 'strategy', strategy: 'custom', base: { territory: 'GB', amount: '4.99' }, multipliers: { US: '11' } })).join('\n')).toMatch(/0\.01 to 10/);
    expect(problems(promo({ type: 'strategy', strategy: 'ppp', base: { territory: 'GB', amount: '4.99' }, exchangeRatesAsOf: '2030-01-01' })).join('\n')).toMatch(/goes with exchangeRates/);
    expect(problems(promo({ type: 'strategy', strategy: 'ppp', base: { territory: 'GB', amount: '4.99' }, rounding: 'nearest-tier' })).length).toBeGreaterThan(0);
  });

  it('takes the stale-PPP CPI table as ratios or as levels by year, one form per table (PRI-270)', () => {
    const household = (cpi: object) => promo({ type: 'strategy', strategy: 'ppp-household', base: { territory: 'GB', amount: '4.99' }, pppStaleness: { mode: 'inflate', cpi } });
    expect((parseOfferSpec(household({ GB: { '2021': '100.0', '2026': '125' } })).pricing as StrategyOfferRule).pppStaleness?.cpi).toEqual({ GB: { '2021': '100', '2026': '125' } });
    expect(problems(household({ GB: '1.2' }))).toEqual([]);
    expect(problems(household({ GB: '1.2', AR: { '2021': '100' } })).join('\n')).toMatch(/not both/);
  });

  it('takes an optional rounding on percentOfCurrent and fixed, and leaves rules without one as they were', () => {
    const percent = { type: 'percentOfCurrent', percent: '50', basis: 'perPeriod', snap: 'nearest' };
    expect(parseOfferSpec(promo(percent)).pricing).toEqual(percent);
    expect(parseOfferSpec(promo({ ...percent, rounding: 'round-up' })).pricing).toEqual({ ...percent, rounding: 'round-up' });
    expect(problems(promo({ ...percent, rounding: 'nearest-tier' })).length).toBeGreaterThan(0);
  });
});

describe('strategyOfferTargets', () => {
  it('gives exactly what the same spec strategy target gives, for the offer territories', () => {
    for (const product of [appleSub, playPlan]) {
      const offer = strategyOfferTargets(rule(), state(product), { territories: ['GB', 'US', 'JP'], now });
      const spec = specTargets({ product, targets: { type: 'strategy', strategy: 'ppp', base: { territory: 'GB', amount: '4.99' }, territories: ['GB', 'US', 'JP'] } }, state(product), { now });
      expect(offer.targets).toEqual(spec.targets);
      expect(Object.keys(offer.targets).sort()).toEqual(['GB', 'JP', 'US']);
      expect(offer.targets.GB).toEqual({ currency: 'GBP', amount: '4.99' });
    }
  });

  it('uses the rounding the rule names, else the spec default per store', () => {
    const play = strategyOfferTargets(rule(), state(playPlan), { territories: ['US'], now });
    expect(play.targets.US.amount).toMatch(/\.99$/);
    const none = strategyOfferTargets(rule({ rounding: 'none' }), state(playPlan), { territories: ['US'], now });
    const spec = specTargets({ product: playPlan, targets: { type: 'strategy', strategy: 'ppp', base: { territory: 'GB', amount: '4.99' }, rounding: 'none', territories: ['US'] } }, state(playPlan), { now });
    expect(none.targets).toEqual(spec.targets);
  });

  it('fills custom-table gaps from PPP (never a silent 1.0) and lists the reference data used', () => {
    const result = strategyOfferTargets(rule({ strategy: 'custom', multipliers: { GB: '1', US: '1.2' } }), state(appleSub), { territories: ['GB', 'US', 'IN'], now });
    expect(Object.keys(result.targets).sort()).toEqual(['GB', 'IN', 'US']);
    expect(Object.keys(result.filled)).toEqual(['IN']);
    expect(result.targets.IN.currency).toBe('INR');
    // Per territory for the review: the table's ratio, the PPP fill marked as such
    expect(result.details.US).toMatchObject({ multiplier: '1.2', source: 'custom' });
    expect(result.details.IN).toMatchObject({ source: 'ppp-fill', exchangeRateSource: 'fallback' });
    expect(Number(result.details.IN.multiplier)).toBeGreaterThan(0);
    // specTargets itself leaves details out unless asked
    expect(specTargets({ product: appleSub, targets: { type: 'strategy', strategy: 'ppp', base: { territory: 'GB', amount: '4.99' }, territories: ['US'] } }, state(appleSub), { now })).not.toHaveProperty('details');
    expect(result.referenceData).toEqual(expect.arrayContaining(['ppp', 'fallbackExchangeRates']));
    expect(result.referenceData).not.toContain('bigmac');
  });

  it('records the index, and the rule rates instead of the fallback table when they cover every currency', () => {
    const rates = { GBP: '0.8', JPY: '150', INR: '83' };
    const result = strategyOfferTargets(rule({ strategy: 'bigmac', exchangeRates: rates, exchangeRatesAsOf: '2029-12-30' }), state(appleSub), { territories: ['GB', 'US'], now });
    expect(result.referenceData).toEqual(['bigmac', 'exchangeRates']);
  });

  it('never prices at 1.0 without a rate: the territory waits for the store conversion', () => {
    const odd: ProductPriceState = { ...state(appleSub), territories: { ...state(appleSub).territories, XX: { territory: 'XX', currency: 'XXX', current: { currency: 'XXX', amount: '1' } } } };
    const result = strategyOfferTargets(rule({ strategy: 'direct' }), odd, { territories: ['XX', 'US'], now });
    expect(result.targets.XX).toBeUndefined();
    expect(result.needsStoreRates).toEqual(['XX']);
    expect(result.skipped).toEqual([expect.objectContaining({ territory: 'XX', reason: 'INVALID_TARGET', detail: expect.stringMatching(/exchange rate/i) })]);
    const withStore = strategyOfferTargets(rule({ strategy: 'direct' }), odd, { territories: ['XX'], now, storeRates: { store: 'app-store', regions: { XX: { currency: 'XXX', unitsPerUsd: 2 } } } });
    expect(withStore.targets.XX.currency).toBe('XXX');
    expect(withStore.warnings).toEqual([expect.objectContaining({ territory: 'XX' })]);
  });
});
