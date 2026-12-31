/**
 * Pure helpers behind the "Store price" column of the bulk reviews (PRI-267):
 * which read to ask for, and what each row shows. The figure is the store's
 * own conversion of the product's current base price; a row without one shows
 * "–" and blocks nothing. Amounts are Decimal strings; a figure in another
 * currency than the row's is never converted.
 */

import {
  compareStoreDifference,
  currencyScale,
  decimalFromNumber,
  isDecimalString,
  moneyToDecimal,
  normalizeDecimal,
  storePriceDifference,
  storePriceFor,
  type Decimal,
  type StorePriceTable,
} from '@/lib/pricing';

export interface StorePriceCell {
  /** "GBP 4.99", or "–" without a figure */
  text: string;
  /** Percentage as a Decimal ("-30.1"), null without a figure */
  difference: Decimal | null;
  /** "−30.1%", "+5%", "0%", or "" */
  differenceText: string;
  /** Why there is no figure, for a tooltip */
  reason?: string;
}

export const NO_STORE_PRICE = '–';

/** App Store subscription: equalizations of the base territory's current point (alpha-2 or alpha-3 in, alpha-2 sent) */
export function appleSubscriptionStorePricesPath(subscriptionId: string, baseTerritoryAlpha2: string | null | undefined): string | null {
  if (!subscriptionId || !baseTerritoryAlpha2 || !/^[A-Z]{2}$/.test(baseTerritoryAlpha2)) return null;
  return `/api/apple/subscriptions/${encodeURIComponent(subscriptionId)}/store-rates?anchor=base&territory=${baseTerritoryAlpha2}`;
}

/**
 * App Store in-app purchase (product ID / SKU): the review's base territory
 * (alpha-2), so the server anchors where the cache key does (PRI-283)
 */
export function appleInAppStorePricesPath(productId: string, baseTerritoryAlpha2: string | null | undefined): string | null {
  if (!productId || !baseTerritoryAlpha2 || !/^[A-Z]{2}$/.test(baseTerritoryAlpha2)) return null;
  return `/api/apple/products/${encodeURIComponent(productId)}/store-rates?anchor=base&territory=${baseTerritoryAlpha2}`;
}

/** Google Play: the base region's current price, as stored (units + nanos) */
export function playStorePricesPath(region: string, current: { currencyCode: string; units?: string; nanos?: number } | null | undefined): string | null {
  if (!/^[A-Z]{2}$/.test(region) || !current || !/^[A-Z]{3}$/.test(current.currencyCode)) return null;
  let amount: string;
  try {
    amount = moneyToDecimal(current.units, current.nanos);
  } catch {
    return null;
  }
  if (!/^\d+(\.\d+)?$/.test(amount) || /^0+(\.0+)?$/.test(amount)) return null;
  return `/api/region-currencies?price=${encodeURIComponent(`${current.currencyCode} ${amount}`)}&region=${region}`;
}

/**
 * The base price a review shows now, as the anchor `useStorePriceColumn` keys
 * its cache by (App Store reads, whose path doesn't carry the price): from a
 * stored Money (in-app purchases) or an App Store customer price string
 * (subscriptions). Null when there is no usable price.
 */
export function storeAnchor(
  territory: string | null | undefined,
  current: { currencyCode: string; units?: string; nanos?: number } | { currency: string; customerPrice: string } | null | undefined
): { territory: string; currency: string; price: Decimal } | null {
  if (!territory || !/^[A-Z]{2}$/.test(territory) || !current) return null;
  let currency: string;
  let price: string;
  try {
    if ('currencyCode' in current) {
      currency = current.currencyCode;
      price = moneyToDecimal(current.units, current.nanos);
    } else {
      currency = current.currency;
      price = current.customerPrice;
    }
  } catch {
    return null;
  }
  if (!/^[A-Z]{3}$/.test(currency) || !isDecimalString(price)) return null;
  return { territory, currency, price: normalizeDecimal(price) };
}

/** A proposed tier price held as a number (App Store subscription review) as a Decimal at the currency's scale */
export function proposedDecimal(amount: number, currency: string): Decimal | null {
  if (!Number.isFinite(amount) || amount < 0) return null;
  return decimalFromNumber(amount, currencyScale(currency));
}

function percentText(difference: Decimal): string {
  if (/^-?0+(\.0+)?$/.test(difference)) return '0%';
  return difference.startsWith('-') ? `−${difference.slice(1)}%` : `+${difference}%`;
}

/** What one row shows, given its territory (alpha-2) and proposed price */
export function storePriceCell(
  table: StorePriceTable | null | undefined,
  territory: string,
  proposed: { currency: string; amount: Decimal | null }
): StorePriceCell {
  const figure = storePriceFor(table, territory, proposed.currency);
  if (!figure) {
    const other = table?.prices[territory];
    return {
      text: NO_STORE_PRICE,
      difference: null,
      differenceText: '',
      reason: !table ? 'No store figure' : other ? `The store's figure is in ${other.currency}` : 'The store gave no figure for this territory',
    };
  }
  const text = `${figure.currency} ${normalizeDecimal(figure.price)}`;
  const difference = proposed.amount !== null && isDecimalString(proposed.amount) ? storePriceDifference(proposed.amount, figure.price) : null;
  return { text, difference, differenceText: difference === null ? '' : percentText(difference) };
}

/** Rows sorted by their store difference (lowest first), rows without one last; stable otherwise */
export function sortByStoreDifference<T extends { store?: StorePriceCell }>(rows: readonly T[]): T[] {
  return rows
    .map((row, index) => ({ row, index }))
    .sort((a, b) => compareStoreDifference(a.row.store?.difference ?? null, b.row.store?.difference ?? null) || a.index - b.index)
    .map(({ row }) => row);
}
