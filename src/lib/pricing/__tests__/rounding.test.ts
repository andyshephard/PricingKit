import { describe, expect, it } from 'vitest';
import { applyRounding, roundToX9Ending } from '../rounding';

describe('roundToX9Ending (nearest-x9 / round-up-x9)', () => {
  it('nearest: the closest price whose last minor-unit digit is 9', () => {
    expect(roundToX9Ending('4.23', 'USD', 'nearest')).toBe('4.19');
    expect(roundToX9Ending('4.26', 'USD', 'nearest')).toBe('4.29');
    expect(roundToX9Ending('1.53', 'USD', 'nearest')).toBe('1.49');
    expect(roundToX9Ending('1.55', 'USD', 'nearest')).toBe('1.59');
    expect(roundToX9Ending('1.59', 'EUR', 'nearest')).toBe('1.59');
    expect(roundToX9Ending('19.99', 'EUR', 'nearest')).toBe('19.99');
  });

  it('nearest: a tie (exactly halfway between two endings) goes up', () => {
    expect(roundToX9Ending('1.54', 'USD', 'nearest')).toBe('1.59');
    expect(roundToX9Ending('9.94', 'USD', 'nearest')).toBe('9.99');
  });

  it('nearest: judged on the exact amount, not on its cents', () => {
    expect(roundToX9Ending('1.5399', 'USD', 'nearest')).toBe('1.49');
    expect(roundToX9Ending('1.5449', 'USD', 'nearest')).toBe('1.59');
    expect(roundToX9Ending('4.234', 'USD', 'nearest')).toBe('4.19');
  });

  it('up: the next price ending in 9 at or above the amount', () => {
    expect(roundToX9Ending('4.23', 'USD', 'up')).toBe('4.29');
    expect(roundToX9Ending('1.51', 'USD', 'up')).toBe('1.59');
    expect(roundToX9Ending('1.55', 'USD', 'up')).toBe('1.59');
    expect(roundToX9Ending('1.59', 'USD', 'up')).toBe('1.59');
    expect(roundToX9Ending('1.591', 'USD', 'up')).toBe('1.69');
    expect(roundToX9Ending('9.995', 'USD', 'up')).toBe('10.09');
  });

  it('amounts below 0.09 become 0.09, the smallest x9 ending', () => {
    for (const direction of ['nearest', 'up'] as const) {
      expect(roundToX9Ending('0.01', 'USD', direction)).toBe('0.09');
      expect(roundToX9Ending('0.03', 'USD', direction)).toBe('0.09');
      expect(roundToX9Ending('0.09', 'USD', direction)).toBe('0.09');
    }
    expect(roundToX9Ending('0.12', 'USD', 'nearest')).toBe('0.09');
    expect(roundToX9Ending('0.12', 'USD', 'up')).toBe('0.19');
  });

  it('zero-decimal currencies: the same 9 / 90 endings as nearest-99 and round-up', () => {
    expect(roundToX9Ending('1234', 'JPY', 'nearest')).toBe('1190');
    expect(roundToX9Ending('1234', 'JPY', 'up')).toBe('1290');
    expect(roundToX9Ending('1260', 'KRW', 'nearest')).toBe('1290');
    expect(roundToX9Ending('123', 'JPY', 'nearest')).toBe('119');
    expect(roundToX9Ending('123', 'JPY', 'up')).toBe('129');
    expect(roundToX9Ending('42.4', 'JPY', 'nearest')).toBe('42');
    expect(roundToX9Ending('42.4', 'JPY', 'up')).toBe('43');
    for (const value of [1234, 1260, 123, 99.5, 42.4, 1999]) {
      expect(applyRounding(value, 'nearest-x9', 'JPY')).toBe(applyRounding(value, 'nearest-99', 'JPY'));
      expect(applyRounding(value, 'round-up-x9', 'JPY')).toBe(applyRounding(value, 'round-up', 'JPY'));
    }
  });

  it('CFA francs: multiples of 100, as nearest-99 and round-up', () => {
    expect(roundToX9Ending('2949', 'XOF', 'nearest')).toBe('2900');
    expect(roundToX9Ending('2950', 'XAF', 'nearest')).toBe('3000');
    expect(roundToX9Ending('2901', 'XOF', 'up')).toBe('3000');
    expect(roundToX9Ending('3000', 'XOF', 'up')).toBe('3000');
    for (const value of [2949, 2950, 2901, 3000]) {
      expect(applyRounding(value, 'nearest-x9', 'XOF')).toBe(applyRounding(value, 'nearest-99', 'XOF'));
      expect(applyRounding(value, 'round-up-x9', 'XAF')).toBe(applyRounding(value, 'round-up', 'XAF'));
    }
  });
});

describe('applyRounding with the x9 modes', () => {
  it('rounds strategy output (a float) to an x9 ending', () => {
    expect(applyRounding(4.23, 'nearest-x9', 'USD')).toBe(4.19);
    expect(applyRounding(4.26, 'nearest-x9', 'USD')).toBe(4.29);
    expect(applyRounding(4.23, 'round-up-x9', 'USD')).toBe(4.29);
    expect(applyRounding(0.04, 'round-up-x9', 'USD')).toBe(0.09);
  });

  it('ignores float noise: 1.59000000001 stays 1.59 when rounding up', () => {
    expect(applyRounding(1.59 + 1e-11, 'round-up-x9', 'USD')).toBe(1.59);
    expect(applyRounding(0.1 * 3 * 5.3, 'round-up-x9', 'USD')).toBe(1.59);
  });
});
