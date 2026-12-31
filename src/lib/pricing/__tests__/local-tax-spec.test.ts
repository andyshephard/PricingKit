import { describe, it, expect } from 'vitest';
import { parsePricingSpec, PricingSpecError, specTargets, type ProductPriceState, type ProductRef, type StoreExchangeRates } from '@/lib/pricing';

// Opt-in local-tax adjustment in specs (PRI-265, board decision 2026-12-31)
const product: ProductRef = { platform: 'google', type: 'subscription', productId: 'pro', basePlanId: 'monthly' };
const state: ProductPriceState = {
  product,
  capturedAt: '2026-12-31T00:00:00Z',
  territories: {
    US: { territory: 'US', currency: 'USD', current: { currency: 'USD', amount: '9.99' } },
    DE: { territory: 'DE', currency: 'EUR', current: { currency: 'EUR', amount: '9.99' } },
    GB: { territory: 'GB', currency: 'GBP', current: { currency: 'GBP', amount: '8.99' } },
  },
};
const targets = { type: 'strategy' as const, strategy: 'direct' as const, base: { territory: 'US', amount: '10' }, rounding: 'none' as const, exchangeRates: { EUR: '0.9', GBP: '0.8' }, includeLocalTax: true };
const storeRates: StoreExchangeRates = { store: 'google-play', regions: {}, taxFactors: { US: 1, DE: 1.19 } };

describe('includeLocalTax in specs', () => {
  it('is accepted on strategy targets and refused with measure "proceeds" (LOCAL_TAX_WITH_PROCEEDS)', () => {
    const spec = (extra: object) => ({ kind: 'pricingkit.spec', schemaVersion: 1, app: { packageName: 'com.example.app' }, products: [{ product, targets, ...extra }] });
    expect(parsePricingSpec(spec({})).products[0].targets).toMatchObject({ includeLocalTax: true });
    expect(() => parsePricingSpec(spec({ measure: 'proceeds' }))).toThrow(PricingSpecError);
    expect(() => parsePricingSpec(spec({ measure: 'proceeds' }))).toThrow(/LOCAL_TAX_WITH_PROCEEDS/);
    expect(() => parsePricingSpec({ ...spec({}), products: [{ product, targets: { type: 'percentOfCurrent', percent: '110', includeLocalTax: true } }] })).toThrow(PricingSpecError);
  });

  it("multiplies each territory's target by its factor over the base's, from the store's figures", () => {
    const result = specTargets({ product, targets }, state, { storeRates });
    expect(result.needsStoreTax).toBeUndefined();
    expect(result.targets.US).toEqual({ currency: 'USD', amount: '10' });
    expect(result.targets.DE).toEqual({ currency: 'EUR', amount: '10.71' });
    expect(result.localTax?.DE).toEqual({ factor: '1.19', source: 'google-play', withoutLocalTax: '9' });
    expect(result.localTax?.US).toEqual({ factor: '1', source: 'google-play', withoutLocalTax: '10' });
  });

  it('prices a territory with no figure without the adjustment, with a warning (never a skip)', () => {
    const result = specTargets({ product, targets }, state, { storeRates });
    expect(result.targets.GB).toEqual({ currency: 'GBP', amount: '8' });
    expect(result.skipped).toEqual([]);
    expect(result.localTax?.GB).toBeUndefined();
    expect(result.warnings).toEqual([{ territory: 'GB', message: expect.stringContaining('no tax figure') }]);
  });

  it('without store figures: asks for them, and meanwhile prices every territory unadjusted with one warning', () => {
    const result = specTargets({ product, targets }, state);
    expect(result.needsStoreTax).toBe(true);
    expect(result.targets.DE).toEqual({ currency: 'EUR', amount: '9' });
    expect(result.localTax).toBeUndefined();
    expect(result.warnings).toEqual([{ territory: 'US', message: expect.stringMatching(/^base territory, .*couldn't be read; every territory is priced without the local-tax adjustment$/) }]);
  });

  it('a base with no figure: one warning, every territory unadjusted', () => {
    const result = specTargets({ product, targets }, state, { storeRates: { store: 'google-play', regions: {}, taxFactors: { DE: 1.19 } } });
    expect(result.targets.DE).toEqual({ currency: 'EUR', amount: '9' });
    expect(result.warnings).toEqual([{ territory: 'US', message: expect.stringContaining('base territory, no tax figure') }]);
  });

  it('a factor outside 1.00-1.35 warns and is still used (no cap, PRI-26)', () => {
    const result = specTargets({ product, targets }, state, { storeRates: { store: 'app-store', regions: {}, taxFactors: { US: 1, DE: 1.5, GB: 1.2 } } });
    expect(result.targets.DE).toEqual({ currency: 'EUR', amount: '13.5' });
    expect(result.warnings).toEqual([{ territory: 'DE', message: expect.stringContaining('outside 1-1.35; used as it is') }]);
  });

  it('changes nothing when off', () => {
    const { includeLocalTax: _off, ...plain } = targets;
    void _off;
    const result = specTargets({ product, targets: plain }, state, { storeRates });
    expect(result.targets.DE).toEqual({ currency: 'EUR', amount: '9' });
    expect(result.localTax).toBeUndefined();
    expect(result.needsStoreTax).toBeUndefined();
  });
});
