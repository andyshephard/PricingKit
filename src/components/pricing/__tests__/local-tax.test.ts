import { describe, it, expect } from 'vitest';
import { localTaxDetail, withLocalTax } from '../local-tax';

// The bulk modals' "Include local tax so proceeds match" (PRI-265)
describe('withLocalTax', () => {
  const base = { store: { store: 'google-play' as const, regions: {} } };
  const read = { store: 'google-play' as const, taxFactors: { US: 1, DE: 1.19 } };

  it('leaves the rate options alone when unticked', () => {
    expect(withLocalTax(base, { include: false, read, store: 'google-play', baseRegion: 'US', loading: false })).toEqual({ rateOptions: base, pending: false });
  });

  it("adds the store's factors when ticked", () => {
    const state = withLocalTax(base, { include: true, read, store: 'google-play', baseRegion: 'US', loading: false });
    expect(state.rateOptions).toEqual({ ...base, localTax: { store: 'google-play', regions: { US: 1, DE: 1.19 } } });
    expect(state.pending).toBe(false);
    expect(state.baseWarning).toBeUndefined();
  });

  it('waits while the figures load (the review button stays disabled)', () => {
    expect(withLocalTax(base, { include: true, read: undefined, store: 'google-play', baseRegion: 'US', loading: true })).toEqual({ rateOptions: base, pending: true });
  });

  it('prices without the adjustment, with one warning, when the base has no figure or the read failed', () => {
    const noBase = withLocalTax(base, { include: true, read, store: 'google-play', baseRegion: 'GB', loading: false });
    expect(noBase.rateOptions).toBe(base);
    expect(noBase.baseWarning).toMatch(/^GB: base territory, no tax figure/);
    const failed = withLocalTax(base, { include: true, read: undefined, store: 'app-store', baseRegion: 'USA', loading: false });
    expect(failed.baseWarning).toMatch(/^USA: base territory, the App Store's proceeds couldn't be read/);
  });

  it('finds an App Store base territory given in alpha-3', () => {
    const state = withLocalTax({}, { include: true, read: { store: 'app-store', taxFactors: { US: 1, GB: 1.2 } }, store: 'app-store', baseRegion: 'GBR', loading: false });
    expect(state.rateOptions.localTax?.regions.GB).toBe(1.2);
  });
});

describe('localTaxDetail', () => {
  it('names the factor, its source and the price without it', () => {
    expect(localTaxDetail({ localTaxFactor: 1.2, localTaxSource: 'google-play', priceWithoutLocalTax: { currencyCode: 'GBP', units: '23', nanos: 990000000 } })).toBe(
      "Local tax ×1.2000 (Google Play's tax figures); £23.99 without it"
    );
  });

  it('is nothing for an unadjusted or flagged region', () => {
    expect(localTaxDetail({})).toBeUndefined();
    expect(localTaxDetail(undefined)).toBeUndefined();
    expect(localTaxDetail({ localTaxFactor: 1.2, localTaxSource: 'app-store', priceWithoutLocalTax: { currencyCode: 'GBP', units: '1' }, error: 'MISSING_EXCHANGE_RATE' })).toBeUndefined();
  });
});
