// The store's own conversion of a product's current base price into every
// territory (PRI-267): Apple's equalizations of the base territory's price
// point, or Google Play's convertRegionPrices of the base region's price.
// Shown next to a proposed price in the bulk reviews ("Store price" column).
// Framework-free; amounts are Decimal strings, never floats.

import { compareDecimal, divideDecimal, isDecimalString, isZeroDecimal, multiplyDecimal, subtractDecimal, type Decimal } from './decimal';

export interface StorePrice {
  currency: string;
  /** What the customer pays (Apple: the point's customerPrice; Play: tax inclusive) */
  price: Decimal;
  /** Tax included in `price` (Play only, when in the same currency) */
  tax?: Decimal;
  /** Apple: the equalized price point */
  pricePointId?: string;
}

export interface StorePriceTable {
  store: 'app-store' | 'google-play';
  /** The current base price the figures convert: territory alpha-2 */
  anchor: { territory: string; currency: string; price: Decimal; pricePointId?: string };
  /** When the store was read (ISO timestamp) */
  readAt: string;
  /** Keyed by alpha-2 territory / Play region code */
  prices: Record<string, StorePrice>;
}

/** A read either gives a table or says why there is none (never a guessed table) */
export type StorePriceResult = { storePrices: StorePriceTable } | { storePrices: null; reason: string };

/** One territory's figure, only when it is in `currency` (a figure in another currency is never converted) */
export function storePriceFor(table: StorePriceTable | null | undefined, territory: string, currency: string): StorePrice | undefined {
  const figure = table?.prices[territory];
  return figure && figure.currency === currency ? figure : undefined;
}

/**
 * (proposed - store) / store as a percentage, one decimal, half-up
 * ("-30.1" = 30.1% below the store's figure; no trailing zeros). Null when the store figure is
 * zero or either amount isn't a Decimal string.
 */
export function storePriceDifference(proposed: Decimal, store: Decimal): Decimal | null {
  if (!isDecimalString(proposed) || !isDecimalString(store) || isZeroDecimal(store)) return null;
  // (proposed - store) x 100 / store, rounded once
  return divideDecimal(multiplyDecimal(subtractDecimal(proposed, store), '100'), store, 1, 'half-up');
}

/** Sort helper for the column: rows without a difference go last */
export function compareStoreDifference(a: Decimal | null, b: Decimal | null): number {
  if (a === null) return b === null ? 0 : 1;
  if (b === null) return -1;
  return compareDecimal(a, b);
}
