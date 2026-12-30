// The ppp-household strategy (PRI-260): household final consumption PPP
// (World Bank PA.NUS.PRVT.PP), beside the GDP-based ppp strategy. Same maths
// and no-skip rules: live figure / market rate, else the static household
// index, else the default multiplier with a warning; never clamped.
import { describe, it, expect } from 'vitest';
import { calculateRegionalPrice, pppFillMultiplier, type DynamicPPPData } from '../strategies';
import { HOUSEHOLD_PPP_INDEX, DEFAULT_HOUSEHOLD_PPP_MULTIPLIER } from '../indexes/ppp-household';
import { PRICING_INDEX } from '../indexes/ppp';
import { strategyReferenceData } from '../freshness';

const rates = { base: 'USD', fetchedAt: '2026-12-30T00:00:00Z', rates: { USD: 1, INR: 100, CHF: 0.8, EUR: 0.9, TWD: 32 } };
const inToCh = (dynamic?: DynamicPPPData, strategy: 'ppp' | 'ppp-household' = 'ppp-household') =>
  calculateRegionalPrice(1000, 'CH', strategy, 'none', undefined, dynamic, { CH: 'CHF' }, rates, 'INR', 'IN');

describe('calculateRegionalPrice — ppp-household strategy', () => {
  it('static household index: the ratio of the two regions\' household figures, unclamped', () => {
    const result = inToCh();
    const expected = HOUSEHOLD_PPP_INDEX.CH.pppMultiplier / HOUSEHOLD_PPP_INDEX.IN.pppMultiplier;
    expect(result.multiplierSource).toBe('static');
    expect(result.multiplier).toBeCloseTo(expected, 9);
    expect(expected).toBeGreaterThan(2);
    // 1000 INR = 10 USD, x multiplier, x 0.8 CHF per USD
    expect(result.rawPrice).toBeCloseTo(10 * expected * 0.8, 1);
    expect(result.warnings).toBeUndefined();
  });

  it('differs from the GDP ppp strategy, which ignores the household data', () => {
    const gdp = inToCh(undefined, 'ppp');
    expect(gdp.multiplier).toBeCloseTo(PRICING_INDEX.CH.pppMultiplier / PRICING_INDEX.IN.pppMultiplier, 9);
    expect(gdp.multiplier).not.toBeCloseTo(inToCh().multiplier, 3);
  });

  it('live household figures from /api/ppp: factor / market rate over the base region\'s, GDP fields ignored', () => {
    const dynamic: DynamicPPPData = {
      IN: { pppMultiplier: 0.3, pppConversionFactor: 30, marketExchangeRate: 100, source: 'imf-weo', household: { pppMultiplier: 0.25, pppConversionFactor: 25, marketExchangeRate: 100, source: 'world-bank', pppYear: 2025 } },
      CH: { pppMultiplier: 1.3, pppConversionFactor: 1.04, marketExchangeRate: 0.8, source: 'imf-weo', household: { pppMultiplier: 1.4, pppConversionFactor: 1.12, marketExchangeRate: 0.8, source: 'world-bank', pppYear: 2025 } },
    };
    const household = inToCh(dynamic);
    expect(household.multiplierSource).toBe('world-bank');
    expect(household.multiplier).toBeCloseTo(1.4 / 0.25, 9);
    expect(household.rawPrice).toBeCloseTo(10 * (1.4 / 0.25) * 0.8, 6);
    const gdp = inToCh(dynamic, 'ppp');
    expect(gdp.multiplierSource).toBe('imf-weo');
    expect(gdp.multiplier).toBeCloseTo(1.3 / 0.3, 9);
  });

  it('a region with GDP data but no household entry from /api/ppp uses the static household index, no warning', () => {
    const result = inToCh({ CH: { pppMultiplier: 1.3, source: 'imf-weo' } });
    expect(result.multiplierSource).toBe('static');
    expect(result.multiplier).toBeCloseTo(HOUSEHOLD_PPP_INDEX.CH.pppMultiplier / HOUSEHOLD_PPP_INDEX.IN.pppMultiplier, 9);
    expect(result.warnings).toBeUndefined();
  });

  it('a static household entry passed by /api/ppp (inflated by CPI) is used as it is', () => {
    const result = inToCh({ CH: { pppMultiplier: 1.3, source: 'static', household: { pppMultiplier: 2.5, source: 'static', pppYear: 2021 } } });
    expect(result.multiplier).toBeCloseTo(2.5 / HOUSEHOLD_PPP_INDEX.IN.pppMultiplier, 9);
  });

  it('a region with no household figure anywhere: the default multiplier with a warning, never skipped', () => {
    expect(Object.hasOwn(HOUSEHOLD_PPP_INDEX, 'TW')).toBe(false);
    const result = calculateRegionalPrice(10, 'TW', 'ppp-household', 'none', undefined, undefined, { TW: 'TWD' }, rates);
    expect(result.error).toBeUndefined();
    expect(result.multiplier).toBe(DEFAULT_HOUSEHOLD_PPP_MULTIPLIER);
    expect(result.rawPrice).toBeCloseTo(10 * 0.5 * 32, 6);
    expect(result.warnings).toEqual(['TW: no household consumption PPP figure in the built-in index; the default multiplier 0.5 was used. Check this price.']);
  });

  it('stale household data: an unchanged price with a warning naming the year', () => {
    const household = { pppMultiplier: 0.8, pppConversionFactor: 0.72, marketExchangeRate: 0.9, source: 'world-bank' as const };
    const dynamic = (extra: object): DynamicPPPData => ({
      US: { pppMultiplier: 1, source: 'static', household: { pppMultiplier: 1, pppConversionFactor: 1, marketExchangeRate: 1, source: 'world-bank' } },
      DE: { pppMultiplier: 0.8, source: 'static', household: { ...household, ...extra } },
    });
    const fresh = calculateRegionalPrice(10, 'DE', 'ppp-household', 'none', undefined, dynamic({}), undefined, rates);
    const stale = calculateRegionalPrice(10, 'DE', 'ppp-household', 'none', undefined, dynamic({ pppYear: 2019, pppStale: true }), undefined, rates);
    expect(stale.rawPrice).toBe(fresh.rawPrice);
    expect(fresh.warnings).toBeUndefined();
    expect(stale.warnings).toEqual(['DE: Household consumption PPP data from 2019 is older than the staleness limit; the price may be off if prices or the currency moved since.']);
  });

  it('a suspect household figure is used as it is, with a warning naming the measure', () => {
    const result = calculateRegionalPrice(
      10,
      'DE',
      'ppp-household',
      'none',
      undefined,
      { DE: { pppMultiplier: 0.8, source: 'static', household: { pppMultiplier: 1, pppConversionFactor: 0.009, marketExchangeRate: 0.9, source: 'world-bank' } } },
      undefined,
      rates
    );
    expect(result.multiplier).toBeCloseTo(0.01 / HOUSEHOLD_PPP_INDEX.US.pppMultiplier, 9);
    expect(result.warnings).toEqual([expect.stringMatching(/^DE: Household consumption PPP figure 0\.010x the US level is outside 0\.1 to 2\.0;/)]);
  });

  it('a custom table\'s PPP fill stays on the GDP measure', () => {
    expect(pppFillMultiplier('CH', 'IN', undefined, { CH: 'CHF' }, rates, 'INR')).toBeCloseTo(PRICING_INDEX.CH.pppMultiplier / PRICING_INDEX.IN.pppMultiplier, 9);
  });

  it('reads the household reference data', () => {
    expect(strategyReferenceData('ppp-household')).toEqual(['pppHousehold']);
  });
});
