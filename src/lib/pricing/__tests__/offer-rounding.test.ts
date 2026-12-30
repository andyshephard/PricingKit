// roundOfferAmount (PRI-257): an offer's optional rounding, done on Decimal
// strings (never through a float), with the same endings as applyRounding.
import { describe, it, expect } from 'vitest';
import { applyRounding, currencyScale, roundOfferAmount } from '../rounding';
import { decimalFromNumber, normalizeDecimal } from '../decimal';

describe('roundOfferAmount', () => {
  it('leaves the amount alone without rounding or with none', () => {
    expect(roundOfferAmount('12.3456', undefined, 'USD')).toBe('12.3456');
    expect(roundOfferAmount('12.3456', 'none', 'USD')).toBe('12.3456');
  });

  it('gives the same endings as applyRounding for ordinary amounts', () => {
    const amounts = ['0', '0.5', '0.99', '1', '4.49', '4.5', '4.991', '5', '5.001', '9.99', '12.3456', '99.5', '100', '149.5', '999', '1000', '1234.56', '9800', '12345'];
    for (const currency of ['USD', 'EUR', 'JPY', 'KRW', 'XOF', 'XAF']) {
      for (const mode of ['nearest-99', 'round-up'] as const) {
        for (const amount of amounts) {
          const expected = normalizeDecimal(decimalFromNumber(applyRounding(Number(amount), mode, currency), currencyScale(currency)));
          expect(roundOfferAmount(amount, mode, currency), `${mode} ${currency} ${amount}`).toBe(expected);
        }
      }
    }
  });

  it('is exact for amounts a float cannot hold, and never throws on a large one', () => {
    expect(roundOfferAmount('123456789012345.99', 'round-up', 'USD')).toBe('123456789012345.99');
    expect(roundOfferAmount('123456789012345.5', 'nearest-99', 'USD')).toBe('123456789012345.99');
    expect(roundOfferAmount('10000000000000000000000', 'round-up', 'USD')).toBe('9999999999999999999999.99');
    expect(roundOfferAmount('10000000000000000000000', 'nearest-99', 'JPY')).toBe('9999999999999999999990');
  });

  it('rounds to a price ending in 9 with nearest-x9 / round-up-x9 (PRI-261)', () => {
    expect(roundOfferAmount('4.23', 'nearest-x9', 'USD')).toBe('4.19');
    expect(roundOfferAmount('4.26', 'nearest-x9', 'USD')).toBe('4.29');
    expect(roundOfferAmount('4.23', 'round-up-x9', 'USD')).toBe('4.29');
    expect(roundOfferAmount('0.03', 'round-up-x9', 'EUR')).toBe('0.09');
    // zero-decimal and CFA currencies: the same endings as nearest-99 / round-up
    expect(roundOfferAmount('1234', 'nearest-x9', 'JPY')).toBe(roundOfferAmount('1234', 'nearest-99', 'JPY'));
    expect(roundOfferAmount('1234', 'round-up-x9', 'JPY')).toBe('1290');
    expect(roundOfferAmount('2949', 'nearest-x9', 'XOF')).toBe('2900');
    expect(roundOfferAmount('2901', 'round-up-x9', 'XOF')).toBe('3000');
  });
});
