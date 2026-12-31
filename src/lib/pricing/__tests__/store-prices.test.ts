import { describe, it, expect } from 'vitest';
import { compareStoreDifference, storePriceDifference, storePriceFor, type StorePriceTable } from '../store-prices';

describe('storePriceDifference (PRI-267)', () => {
  it('(proposed - store) / store as a percentage, one decimal, half-up, in Decimal maths', () => {
    expect(storePriceDifference('3.49', '4.99')).toBe('-30.1');
    expect(storePriceDifference('4.99', '4.99')).toBe('0');
    expect(storePriceDifference('500', '450')).toBe('11.1');
    expect(storePriceDifference('0.1', '0.3')).toBe('-66.7');
  });

  it('no difference against a zero figure or a non-decimal', () => {
    expect(storePriceDifference('1', '0')).toBeNull();
    expect(storePriceDifference('1e3', '4.99')).toBeNull();
  });

  it('sorts by difference with the rows without one last', () => {
    expect(['5', null, '-30.1', '0'].sort(compareStoreDifference)).toEqual(['-30.1', '0', '5', null]);
  });
});

describe('storePriceFor (PRI-267)', () => {
  const table: StorePriceTable = {
    store: 'google-play',
    anchor: { territory: 'US', currency: 'USD', price: '4.99' },
    readAt: '2026-12-31T00:00:00.000Z',
    prices: { AR: { currency: 'USD', price: '4.99' }, GB: { currency: 'GBP', price: '4.99' } },
  };
  it("gives a territory's figure only in the row's currency (never converted)", () => {
    expect(storePriceFor(table, 'GB', 'GBP')?.price).toBe('4.99');
    expect(storePriceFor(table, 'AR', 'ARS')).toBeUndefined();
    expect(storePriceFor(table, 'DE', 'EUR')).toBeUndefined();
    expect(storePriceFor(null, 'GB', 'GBP')).toBeUndefined();
  });
});
