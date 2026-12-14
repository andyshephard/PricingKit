import { describe, expect, it } from 'vitest';
import { BUILT_IN_CONVERSION_RATES, convertAmount, describeConversion, describeRate } from '../currency-change';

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
