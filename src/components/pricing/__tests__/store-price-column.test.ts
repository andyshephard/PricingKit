import { describe, it, expect } from 'vitest';
import {
  appleInAppStorePricesPath,
  appleSubscriptionStorePricesPath,
  playStorePricesPath,
  proposedDecimal,
  sortByStoreDifference,
  storePriceCell,
  storeAnchor,
} from '../store-price-column';
import type { StorePriceTable } from '@/lib/pricing';

const table: StorePriceTable = {
  store: 'app-store',
  anchor: { territory: 'GB', currency: 'GBP', price: '4.99', pricePointId: 'p-gb' },
  readAt: '2026-12-31T00:00:00.000Z',
  prices: {
    GB: { currency: 'GBP', price: '4.99', pricePointId: 'p-gb' },
    US: { currency: 'USD', price: '5.99', pricePointId: 'p-us' },
    BG: { currency: 'EUR', price: '4.99', pricePointId: 'p-bg' },
  },
};

describe('store price read paths (PRI-267)', () => {
  it('App Store subscription: alpha-2 base territory required, no default', () => {
    expect(appleSubscriptionStorePricesPath('123', 'GB')).toBe('/api/apple/subscriptions/123/store-rates?anchor=base&territory=GB');
    expect(appleSubscriptionStorePricesPath('123', 'GBR')).toBeNull();
    expect(appleSubscriptionStorePricesPath('123', null)).toBeNull();
    expect(appleSubscriptionStorePricesPath('', 'GB')).toBeNull();
  });

  it('App Store in-app purchase: the product ID, encoded', () => {
    expect(appleInAppStorePricesPath('com.example.coins 100', 'US')).toBe('/api/apple/products/com.example.coins%20100/store-rates?anchor=base&territory=US');
    expect(appleInAppStorePricesPath('com.example.coins', 'USA')).toBeNull();
    expect(appleInAppStorePricesPath('com.example.coins', null)).toBeNull();
    expect(appleInAppStorePricesPath('', 'US')).toBeNull();
  });

  it("Google Play: the base region's current price as an exact decimal; none, zero or a bad amount sends nothing", () => {
    expect(playStorePricesPath('GB', { currencyCode: 'GBP', units: '4', nanos: 990000000 })).toBe('/api/region-currencies?price=GBP%204.99&region=GB');
    expect(playStorePricesPath('JP', { currencyCode: 'JPY', units: '1200' })).toBe('/api/region-currencies?price=JPY%201200&region=JP');
    expect(playStorePricesPath('GB', null)).toBeNull();
    expect(playStorePricesPath('GB', { currencyCode: 'GBP', units: '0' })).toBeNull();
    expect(playStorePricesPath('GB', { currencyCode: 'GBP', units: 'x' })).toBeNull();
    expect(playStorePricesPath('GBR', { currencyCode: 'GBP', units: '4' })).toBeNull();
  });
});

describe('storePriceCell (PRI-267)', () => {
  it("shows the store figure in the row's currency and the Decimal difference", () => {
    expect(storePriceCell(table, 'US', { currency: 'USD', amount: '4.19' })).toEqual({ text: 'USD 5.99', difference: '-30.1', differenceText: '−30.1%' });
    expect(storePriceCell(table, 'GB', { currency: 'GBP', amount: '4.99' })).toEqual({ text: 'GBP 4.99', difference: '0', differenceText: '0%' });
    expect(storePriceCell(table, 'BG', { currency: 'EUR', amount: '5.49' }).differenceText).toBe('+10%');
  });

  it('no figure, another currency, or no table: "–" with a reason, never converted', () => {
    expect(storePriceCell(table, 'JP', { currency: 'JPY', amount: '900' })).toEqual({ text: '–', difference: null, differenceText: '', reason: 'The store gave no figure for this territory' });
    expect(storePriceCell(table, 'BG', { currency: 'BGN', amount: '9.99' }).reason).toBe("The store's figure is in EUR");
    expect(storePriceCell(null, 'GB', { currency: 'GBP', amount: '4.99' }).text).toBe('–');
  });

  it('a figure without a proposed amount shows no difference', () => {
    expect(storePriceCell(table, 'GB', { currency: 'GBP', amount: null })).toEqual({ text: 'GBP 4.99', difference: null, differenceText: '' });
  });
});

describe('proposedDecimal and sorting (PRI-267)', () => {
  it("a tier price held as a number becomes a Decimal at the currency's scale", () => {
    expect(proposedDecimal(4.99, 'USD')).toBe('4.99');
    expect(proposedDecimal(900, 'JPY')).toBe('900');
    expect(proposedDecimal(Number.NaN, 'USD')).toBeNull();
  });

  it('sorts lowest difference first, rows without a figure last, otherwise stable', () => {
    const cell = (difference: string | null) => ({ text: '', difference, differenceText: '' });
    const rows = [
      { id: 'a', store: cell('5') },
      { id: 'b', store: cell(null) },
      { id: 'c', store: cell('-30.1') },
      { id: 'd' },
      { id: 'e', store: cell('5') },
    ];
    expect(sortByStoreDifference(rows).map((r) => r.id)).toEqual(['c', 'a', 'e', 'b', 'd']);
  });
});

describe('storeAnchor (PRI-282)', () => {
  it('from a stored Money or an App Store customer price, canonical; null without a usable price', () => {
    expect(storeAnchor('US', { currencyCode: 'USD', units: '4', nanos: 990000000 })).toEqual({ territory: 'US', currency: 'USD', price: '4.99' });
    expect(storeAnchor('GB', { currency: 'GBP', customerPrice: '3.990' })).toEqual({ territory: 'GB', currency: 'GBP', price: '3.99' });
    expect(storeAnchor('USA', { currency: 'USD', customerPrice: '4.99' })).toBeNull();
    expect(storeAnchor('US', null)).toBeNull();
    expect(storeAnchor(null, { currency: 'USD', customerPrice: '4.99' })).toBeNull();
    expect(storeAnchor('US', { currency: 'USD', customerPrice: 'n/a' })).toBeNull();
  });
});
