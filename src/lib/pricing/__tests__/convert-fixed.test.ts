import { describe, it, expect } from 'vitest';
import { convertFixedAmount, formatRate } from '../convert-fixed';

const rates = { USD: 1, JPY: 150, EUR: 0.9, XOF: 600, ARS: 1000 };

describe('convertFixedAmount', () => {
  it('converts through USD and rounds by the mode, to the currency\'s decimals', () => {
    expect(convertFixedAmount('9.99', 'USD', 'JPY', rates, 'nearest-99')).toEqual({ amount: '1490', currency: 'JPY', rate: 150 });
    expect(convertFixedAmount('9.99', 'USD', 'JPY', rates, 'round-up')).toMatchObject({ amount: '1590' });
    expect(convertFixedAmount('9.99', 'USD', 'JPY', rates, 'none')).toMatchObject({ amount: '1499' });
    expect(convertFixedAmount('9.99', 'USD', 'EUR', rates, 'none')).toMatchObject({ amount: '8.99' });
    expect(convertFixedAmount('10', 'EUR', 'USD', rates, 'nearest-99')).toMatchObject({ amount: '10.99', currency: 'USD' });
    expect(convertFixedAmount('5000', 'ARS', 'USD', rates, 'nearest-99')).toMatchObject({ amount: '4.99', rate: 0.001 });
    // CFA francs: multiples of 100
    expect(convertFixedAmount('4.99', 'USD', 'XOF', rates, 'nearest-99')).toMatchObject({ amount: '3000' });
  });

  it('keeps zero at zero', () => {
    expect(convertFixedAmount('0', 'USD', 'JPY', rates, 'nearest-99')).toEqual({ amount: '0', currency: 'JPY', rate: 150 });
  });

  it('never falls back to a 1.0 rate', () => {
    expect(convertFixedAmount('9.99', 'USD', 'XYZ', rates, 'none')).toEqual({ error: 'MISSING_EXCHANGE_RATE', currency: 'XYZ' });
    expect(convertFixedAmount('9.99', 'XYZ', 'USD', rates, 'none')).toEqual({ error: 'MISSING_EXCHANGE_RATE', currency: 'XYZ' });
    expect(convertFixedAmount('9.99', 'USD', 'EUR', { EUR: 0 }, 'none')).toEqual({ error: 'MISSING_EXCHANGE_RATE', currency: 'EUR' });
    // USD is 1 by definition, even when a table leaves it out
    expect(convertFixedAmount('1', 'USD', 'EUR', { EUR: 0.9 }, 'none')).toMatchObject({ amount: '0.9' });
  });
});

describe('formatRate', () => {
  it('shows 6 significant digits', () => {
    expect(formatRate(150)).toBe('150');
    expect(formatRate(151.23456789)).toBe('151.235');
    expect(formatRate(0.00661234567)).toBe('0.00661235');
  });
});
