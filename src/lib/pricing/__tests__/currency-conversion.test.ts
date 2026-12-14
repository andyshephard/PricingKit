import { describe, expect, it } from 'vitest';
import { BUILT_IN_CONVERSION_RATES, convertAmount, describeConversion, describeRate, storeConversionRates } from '../currency-change';

describe('convertAmount', () => {
  const rates = { rates: { ARS: '1000', EUR: 0.8 }, source: 'test rates' };

  it('converts through the US dollar rates', () => {
    const c = convertAmount('9999', 'ARS', 'USD', [rates])!;
    expect(c.converted).toBe('9.999');
    expect(c.rate).toBe('0.001');
    expect(describeRate(c)).toBe('1 USD = 1000 ARS');
    expect(describeConversion(c)).toBe('converted ARS 9999 to USD 9.999 at 1 USD = 1000 ARS (test rates)');
  });

  it('converts between two non-dollar currencies', () => {
    const c = convertAmount('8', 'EUR', 'ARS', [rates])!;
    expect(c.converted).toBe('10000');
    expect(describeRate(c)).toBe('1 EUR = 1250 ARS');
  });

  it('takes the first table that has both currencies, never a rate of 1', () => {
    expect(convertAmount('1', 'ARS', 'XYZ', [rates])).toBeUndefined();
    const c = convertAmount('1456.11', 'ARS', 'USD', [{ rates: { EUR: 1 }, source: 'no ARS' }, BUILT_IN_CONVERSION_RATES])!;
    expect(c.source).toMatch(/^built-in fallback rates of \d{4}-\d{2}-\d{2}$/);
    expect(c.converted).toBe('1');
  });
});

describe('storeConversionRates', () => {
  it("turns a store's per-region conversion into a table by currency, used after the built-in rates", () => {
    const table = storeConversionRates({
      store: 'google-play',
      regions: { DE: { currency: 'EUR', unitsPerUsd: 0.9 }, AT: { currency: 'EUR', unitsPerUsd: 0.91 }, XQ: { currency: 'XQQ', unitsPerUsd: 2 }, ZZ: { currency: 'ZZZ', unitsPerUsd: 0 } },
    });
    // The first region (sorted) billed in a currency gives its rate; unusable rates are dropped
    expect(table).toEqual({ rates: { EUR: 0.91, XQQ: 2 }, source: "Google Play's own price conversion" });
    const c = convertAmount('9999', 'ARS', 'XQQ', [BUILT_IN_CONVERSION_RATES, table]);
    // ARS from the built-in rates, XQQ (none built in) from the store's: both named
    expect(c?.source).toMatch(/^built-in fallback rates of \d{4}-\d{2}-\d{2}; Google Play's own price conversion$/);
  });
});
