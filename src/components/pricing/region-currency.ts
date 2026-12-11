import type { Money } from '@/lib/google-play/types';

export interface StoredCurrencyChange {
  region: string;
  /** The currency Google Play bills the region in now */
  to: string;
  /** The stored price, still in the old currency */
  price: Money;
}

/** Regions whose stored price is in another currency than Play bills them in now, sorted */
export function storedCurrencyChanges(
  prices: Record<string, Money | undefined>,
  live: Record<string, string> | undefined
): StoredCurrencyChange[] {
  if (!live) return [];
  return Object.entries(prices)
    .filter((entry): entry is [string, Money] => Boolean(entry[1]?.currencyCode && live[entry[0]] && live[entry[0]] !== entry[1]!.currencyCode))
    .map(([region, price]) => ({ region, to: live[region], price }))
    .sort((a, b) => a.region.localeCompare(b.region));
}

/** Plain amount with its currency code: "ARS 9999", "USD 4.99" (no locale grouping, so it reads the same everywhere) */
export function plainMoney(money: Money): string {
  const units = money.units || '0';
  const nanos = money.nanos ?? 0;
  if (!nanos) return `${money.currencyCode} ${units}`;
  return `${money.currencyCode} ${units}.${String(nanos).padStart(9, '0').replace(/0+$/, '')}`;
}

/** "AR: billing now in USD (was ARS 9999)" */
export function describeStoredCurrencyChange(change: StoredCurrencyChange): string {
  return `${change.region}: billing now in ${change.to} (was ${plainMoney(change.price)})`;
}

/** The currency a new price for a region is given in: Play's live one, else the built-in table's */
export function regionPriceCurrency(region: string, live: Record<string, string> | undefined, fallback: string): string {
  return live?.[region] ?? fallback;
}
