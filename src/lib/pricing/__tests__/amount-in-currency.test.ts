import { describe, it, expect } from 'vitest';
import { amountInCurrency } from '../rounding';

describe('amountInCurrency', () => {
  it('keeps amounts within the currency scale exactly', () => {
    expect(amountInCurrency(4.99, 'USD')).toEqual({ amount: '4.99' });
    expect(amountInCurrency(0.1, 'EUR')).toEqual({ amount: '0.1' });
    expect(amountInCurrency(0, 'USD')).toEqual({ amount: '0' });
    expect(amountInCurrency(480, 'JPY')).toEqual({ amount: '480' });
    expect(amountInCurrency(1500, 'XOF')).toEqual({ amount: '1500' });
  });

  it('refuses more decimals than the currency has, never rounds', () => {
    expect(amountInCurrency(4.999, 'USD')).toEqual({ error: expect.stringMatching(/USD has 2 decimals/) });
    expect(amountInCurrency(4.9999999999, 'USD')).toEqual({ error: expect.stringMatching(/USD has 2 decimals/) });
    expect(amountInCurrency(1e-7, 'USD')).toEqual({ error: expect.stringMatching(/USD has 2 decimals/) });
    expect(amountInCurrency(100.5, 'JPY')).toEqual({ error: expect.stringMatching(/JPY has no decimals/) });
    expect(amountInCurrency(1500.5, 'KRW')).toEqual({ error: expect.stringMatching(/KRW has no decimals/) });
  });

  it('refuses negative and non-finite amounts', () => {
    for (const value of [-1, NaN, Infinity]) expect(amountInCurrency(value, 'USD')).toHaveProperty('error');
  });
});
