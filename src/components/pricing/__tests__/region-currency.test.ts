import { describe, it, expect } from 'vitest';
import { describeStoredCurrencyChange, regionPriceCurrency, storedCurrencyChanges } from '../region-currency';

const live = { US: 'USD', AR: 'USD', BG: 'EUR' };

describe('storedCurrencyChanges', () => {
  it("flags each region whose stored price isn't in the currency Play bills it in now", () => {
    const changes = storedCurrencyChanges(
      {
        US: { currencyCode: 'USD', units: '9', nanos: 990000000 },
        AR: { currencyCode: 'ARS', units: '9999' },
        BG: { currencyCode: 'BGN', units: '19', nanos: 990000000 },
        JP: { currencyCode: 'JPY', units: '1200' }, // not in the live data: not judged
      },
      live
    );
    expect(changes.map(describeStoredCurrencyChange)).toEqual(['AR: billing now in USD (was ARS 9999)', 'BG: billing now in EUR (was BGN 19.99)']);
  });

  it('flags nothing before the live data has loaded', () => {
    expect(storedCurrencyChanges({ AR: { currencyCode: 'ARS', units: '9999' } }, undefined)).toEqual([]);
  });
});

describe('regionPriceCurrency', () => {
  it("prices a new edit in Play's live currency, the built-in table only as a fallback", () => {
    expect(regionPriceCurrency('AR', live, 'ARS')).toBe('USD');
    expect(regionPriceCurrency('JP', live, 'JPY')).toBe('JPY');
    expect(regionPriceCurrency('AR', undefined, 'ARS')).toBe('ARS');
  });
});
