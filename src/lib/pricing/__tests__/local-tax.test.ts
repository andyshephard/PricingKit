import { describe, it, expect } from 'vitest';
import { localTaxAdjustment, localTaxFactors, playTaxFactor, taxFactorsFromEqualizedPrices, type LocalTaxFactors } from '../local-tax';
import { calculateRegionalPrice } from '../strategies';

describe('taxFactorsFromEqualizedPrices', () => {
  // GB: 20% VAT taken out before the 30% commission; DE 19%
  const points = [
    { territory: 'US', customerPrice: '99.99', proceeds: '69.99' },
    { territory: 'GB', customerPrice: '99.99', proceeds: '58.33' },
    { territory: 'DE', customerPrice: '109.99', proceeds: '64.70' },
  ];

  it("divides each territory's customer price over proceeds by the US one's", () => {
    const factors = taxFactorsFromEqualizedPrices(points);
    expect(factors.US).toBe(1);
    expect(factors.GB).toBeCloseTo(1.2, 3);
    expect(factors.DE).toBeCloseTo(1.19, 3);
  });

  it('cancels the commission (15% gives the same factors as 30%)', () => {
    const at15 = points.map((p) => ({ ...p, proceeds: ((Number(p.proceeds) / 0.7) * 0.85).toFixed(2) }));
    const factors = taxFactorsFromEqualizedPrices(at15);
    expect(factors.GB).toBeCloseTo(1.2, 3);
    expect(factors.DE).toBeCloseTo(1.19, 3);
  });

  it('gives none without a usable US point, and leaves out unreadable territories', () => {
    expect(taxFactorsFromEqualizedPrices(points.slice(1))).toEqual({});
    expect(taxFactorsFromEqualizedPrices([...points, { territory: 'FR', customerPrice: '9.99' }, { territory: 'IT', customerPrice: '9.99', proceeds: '0' }])).not.toHaveProperty('FR');
    expect(taxFactorsFromEqualizedPrices([...points, { territory: 'IT', customerPrice: '9.99', proceeds: '0' }])).not.toHaveProperty('IT');
  });
});

describe('playTaxFactor', () => {
  it('is price over price minus tax', () => {
    expect(playTaxFactor(119.99, 20)).toBeCloseTo(119.99 / 99.99, 10);
    expect(playTaxFactor(100, 0)).toBe(1);
  });

  it('is none for unusable figures', () => {
    expect(playTaxFactor(0, 0)).toBeUndefined();
    expect(playTaxFactor(10, 10)).toBeUndefined();
    expect(playTaxFactor(10, -1)).toBeUndefined();
    expect(playTaxFactor(Number.NaN, 0)).toBeUndefined();
  });
});

describe('localTaxAdjustment', () => {
  const factors: LocalTaxFactors = { store: 'app-store', regions: { US: 1, GB: 1.2, DE: 1.19, XX: 1.6 } };

  it('is the territory factor over the base one', () => {
    expect(localTaxAdjustment(factors, ['GB'], ['US'])).toEqual({ factor: 1.2, territoryFactor: 1.2, source: 'app-store', warnings: [] });
    expect(localTaxAdjustment(factors, ['US'], ['GB']).factor).toBeCloseTo(1 / 1.2, 10);
  });

  it('tries the codes in order (alpha-3 as given, then alpha-2)', () => {
    expect(localTaxAdjustment(factors, ['GBR', 'GB'], ['USA', 'US']).factor).toBe(1.2);
  });

  it('prices a territory with no figure without the adjustment, with a warning (never a skip)', () => {
    const adj = localTaxAdjustment(factors, ['FR'], ['US']);
    expect(adj.factor).toBeUndefined();
    expect(adj.warnings).toEqual([expect.stringContaining('FR: no tax figure')]);
  });

  it('leaves every territory unadjusted, with a warning, when the base has no figure', () => {
    const adj = localTaxAdjustment(factors, ['GB'], ['FR']);
    expect(adj.factor).toBeUndefined();
    expect(adj.territoryFactor).toBe(1.2);
    expect(adj.warnings).toEqual([expect.stringContaining('base territory FR')]);
  });

  it('warns about a factor outside the range and still uses it (no cap, PRI-26)', () => {
    const adj = localTaxAdjustment(factors, ['XX'], ['US']);
    expect(adj.factor).toBe(1.6);
    expect(adj.warnings).toEqual([expect.stringContaining('outside 1-1.35; used as it is')]);
    expect(localTaxAdjustment({ store: 'google-play', regions: { US: 1, YY: 0.9 } }, ['YY'], ['US']).factor).toBe(0.9);
  });
});

describe('calculateRegionalPrice with local tax', () => {
  const rates = { rates: { USD: 1, EUR: 0.9, GBP: 0.8 }, base: 'USD', fetchedAt: '2026-12-31T00:00:00Z' };
  const currencies = { US: 'USD', DE: 'EUR', GB: 'GBP' };
  const localTax: LocalTaxFactors = { store: 'google-play', regions: { US: 1, DE: 1.19, GB: 1.2 } };

  it('multiplies the strategy price by the factor before rounding, and keeps the price without it', () => {
    const plain = calculateRegionalPrice(10, 'DE', 'direct', 'none', undefined, undefined, currencies, rates, 'USD', 'US');
    const taxed = calculateRegionalPrice(10, 'DE', 'direct', 'none', undefined, undefined, currencies, rates, 'USD', 'US', undefined, { localTax });
    expect(plain.rawPrice).toBeCloseTo(9, 6);
    expect(taxed.rawPrice).toBeCloseTo(10.71, 2);
    expect(taxed.localTaxFactor).toBeCloseTo(1.19, 10);
    expect(taxed.localTaxSource).toBe('google-play');
    expect(taxed.priceWithoutLocalTax).toEqual(plain.price);
    expect(plain).not.toHaveProperty('localTaxFactor');
  });

  it('rounds the adjusted price (nearest-99)', () => {
    const taxed = calculateRegionalPrice(10, 'DE', 'direct', 'nearest-99', undefined, undefined, currencies, rates, 'USD', 'US', undefined, { localTax });
    expect(taxed.price.units).toBe('10');
    expect(taxed.price.nanos).toBe(990000000);
  });

  it('is relative to the base territory', () => {
    const fromGb = calculateRegionalPrice(8, 'US', 'direct', 'none', undefined, undefined, currencies, rates, 'GBP', 'GB', undefined, { localTax });
    expect(fromGb.rawPrice).toBeCloseTo(10 / 1.2, 2);
  });

  it('adds the warning and leaves the price unadjusted for a territory with no figure', () => {
    const taxed = calculateRegionalPrice(10, 'DE', 'direct', 'none', undefined, undefined, currencies, rates, 'USD', 'US', undefined, { localTax: { store: 'app-store', regions: { US: 1 } } });
    expect(taxed.rawPrice).toBeCloseTo(9, 6);
    expect(taxed).not.toHaveProperty('localTaxFactor');
    expect(taxed.warnings).toEqual(expect.arrayContaining([expect.stringContaining('DE: no tax figure')]));
  });
});

describe('localTaxFactors', () => {
  it('turns a store read with factors into LocalTaxFactors, and none without', () => {
    expect(localTaxFactors({ store: 'app-store', taxFactors: { US: 1, GB: 1.2 } })).toEqual({ store: 'app-store', regions: { US: 1, GB: 1.2 } });
    expect(localTaxFactors({ store: 'google-play', taxFactors: {} })).toBeUndefined();
    expect(localTaxFactors({ store: 'google-play' })).toBeUndefined();
    expect(localTaxFactors(undefined)).toBeUndefined();
  });
});
