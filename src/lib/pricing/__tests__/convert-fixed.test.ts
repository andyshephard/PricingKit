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

  // PRI-203 (board rule, 2026-12-14): a converted non-zero price never becomes 0,
  // and never jumps to a price ending far above the exact conversion
  it('never turns a non-zero amount into 0: at least the currency\'s smallest unit, flagged', () => {
    const idr = { USD: 1, IDR: 16000, JPY: 150, XOF: 600 };
    expect(convertFixedAmount('50', 'IDR', 'USD', idr, 'none')).toEqual({ amount: '0.01', currency: 'USD', rate: 1 / 16000, adjustment: 'SMALLEST_UNIT' });
    expect(convertFixedAmount('1', 'USD', 'JPY', { USD: 1, JPY: 0.001 }, 'none')).toMatchObject({ amount: '1', adjustment: 'SMALLEST_UNIT' });
    // rounding to the decimals that stays non-zero is not an adjustment
    expect(convertFixedAmount('100', 'IDR', 'USD', idr, 'none')).toEqual({ amount: '0.01', currency: 'USD', rate: 1 / 16000 });
  });

  it('uses a price ending only when the exact amount reaches the smallest one, else rounds up to the decimals', () => {
    // USD 0.10 -> EUR 0.09: not EUR 0.99
    expect(convertFixedAmount('0.10', 'USD', 'EUR', rates, 'nearest-99')).toEqual({ amount: '0.09', currency: 'EUR', rate: 0.9, adjustment: 'BELOW_PRICE_ENDING' });
    expect(convertFixedAmount('0.10', 'USD', 'EUR', rates, 'round-up')).toMatchObject({ amount: '0.09', adjustment: 'BELOW_PRICE_ENDING' });
    // JPY 1 -> USD 0.00667: one cent, not USD 0.99
    expect(convertFixedAmount('1', 'JPY', 'USD', rates, 'nearest-99')).toMatchObject({ amount: '0.01', adjustment: 'BELOW_PRICE_ENDING' });
    // rounded up, never down: USD 0.5 -> EUR 0.45, USD 0.51 -> EUR 0.459 -> 0.46
    expect(convertFixedAmount('0.51', 'USD', 'EUR', rates, 'nearest-99')).toMatchObject({ amount: '0.46' });
    // CFA francs: endings are multiples of 100, so XOF 60 stays 60
    expect(convertFixedAmount('0.10', 'USD', 'XOF', rates, 'nearest-99')).toMatchObject({ amount: '60', adjustment: 'BELOW_PRICE_ENDING' });
    // JPY's smallest ending is 1: JPY 1.5 is rounded as usual
    expect(convertFixedAmount('0.01', 'USD', 'JPY', rates, 'nearest-99')).toEqual({ amount: '2', currency: 'JPY', rate: 150 });
    // at or above the smallest ending, the ending is used (and may be below the amount)
    expect(convertFixedAmount('1.10', 'USD', 'EUR', rates, 'nearest-99')).toEqual({ amount: '0.99', currency: 'EUR', rate: 0.9 });
    expect(convertFixedAmount('0.17', 'USD', 'XOF', rates, 'round-up')).toEqual({ amount: '200', currency: 'XOF', rate: 600 });
    expect(convertFixedAmount('999.5', 'JPY', 'JPY', { JPY: 150 }, 'round-up')).toMatchObject({ amount: '1009' });
  });

  it('rounds to an x9 ending with nearest-x9 / round-up-x9 (GitHub PR #12)', () => {
    // 9.99 x 0.9 = EUR 8.991
    expect(convertFixedAmount('9.99', 'USD', 'EUR', rates, 'nearest-x9')).toEqual({ amount: '8.99', currency: 'EUR', rate: 0.9 });
    // 4.70 x 0.9 = EUR 4.23
    expect(convertFixedAmount('4.70', 'USD', 'EUR', rates, 'nearest-x9')).toMatchObject({ amount: '4.19' });
    expect(convertFixedAmount('4.70', 'USD', 'EUR', rates, 'round-up-x9')).toMatchObject({ amount: '4.29' });
    // zero-decimal and CFA currencies: as nearest-99 / round-up
    expect(convertFixedAmount('9.99', 'USD', 'JPY', rates, 'nearest-x9')).toMatchObject({ amount: '1490' });
    expect(convertFixedAmount('9.99', 'USD', 'JPY', rates, 'round-up-x9')).toMatchObject({ amount: '1590' });
    expect(convertFixedAmount('4.99', 'USD', 'XOF', rates, 'nearest-x9')).toMatchObject({ amount: '3000' });
  });

  it('x9 endings start at 0.09: below that the amount is rounded up to the decimals', () => {
    // USD 0.10 -> EUR 0.09: the smallest x9 ending itself
    expect(convertFixedAmount('0.10', 'USD', 'EUR', rates, 'nearest-x9')).toEqual({ amount: '0.09', currency: 'EUR', rate: 0.9 });
    // USD 0.05 -> EUR 0.045: below 0.09, so 0.05, flagged
    expect(convertFixedAmount('0.05', 'USD', 'EUR', rates, 'round-up-x9')).toEqual({ amount: '0.05', currency: 'EUR', rate: 0.9, adjustment: 'BELOW_PRICE_ENDING' });
    // USD 0.30 -> EUR 0.27: an x9 ending, not jumped to 0.99
    expect(convertFixedAmount('0.30', 'USD', 'EUR', rates, 'nearest-x9')).toMatchObject({ amount: '0.29' });
    expect(convertFixedAmount('0.30', 'USD', 'EUR', rates, 'round-up-x9')).toMatchObject({ amount: '0.29' });
  });
});

describe('formatRate', () => {
  it('shows 6 significant digits', () => {
    expect(formatRate(150)).toBe('150');
    expect(formatRate(151.23456789)).toBe('151.235');
    expect(formatRate(0.00661234567)).toBe('0.00661235');
  });
});
