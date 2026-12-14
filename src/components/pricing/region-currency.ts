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

/**
 * The currency each region is priced in by a bulk strategy: Play's live
 * billing currency where known, else the stored price's (the strategy falls
 * back to its built-in table for the rest). A region Play moved to a new
 * currency (AR: ARS -> USD) is priced in the new one, never the old.
 */
export function billingCurrencies(
  stored: Record<string, Money | undefined>,
  live: Record<string, string> | undefined
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [region, money] of Object.entries(stored)) if (money?.currencyCode) out[region] = money.currencyCode;
  return { ...out, ...(live ?? {}) };
}

/** Currency-changed regions an edit leaves without a price in the new currency (Google Play refuses the edit until each has one) */
export function unpricedCurrencyChanges(changes: StoredCurrencyChange[], newPrices: Record<string, Money | undefined>): StoredCurrencyChange[] {
  return changes.filter((change) => newPrices[change.region]?.currencyCode !== change.to);
}

/** A /api/bulk preview result's currency-changed regions */
interface BulkCurrencyChanges {
  id: string;
  basePlanId?: string;
  currencyChanges?: Array<{ regionCode: string; billedIn: string; storedPrice: string; priced: boolean }>;
  /** The route's notes per region; CURRENCY_CONVERTED says how a region's price was converted (both currencies, rate, source) */
  warnings?: ReadonlyArray<{ regionCode: string; code: string; message: string }>;
}

/**
 * One line per item and currency-changed region of a /api/bulk preview:
 * "premium / monthly · AR: billing now in USD (was ARS 9999); converted ARS
 * 9999 to USD 6.87 at 1 USD = 1456.11 ARS (...), then applied the percentage"
 */
export function currencyChangeLines(preview: BulkCurrencyChanges[]): string[] {
  return preview.flatMap((r) =>
    (r.currencyChanges ?? []).map((c) => {
      const label = r.basePlanId ? `${r.id} / ${r.basePlanId}` : r.id;
      const converted = c.priced ? r.warnings?.find((w) => w.regionCode === c.regionCode && w.code === 'CURRENCY_CONVERTED') : undefined;
      if (converted) return `${label} · ${converted.message}`;
      return `${label} · ${c.regionCode}: billing now in ${c.billedIn} (was ${c.storedPrice})${
        c.priced ? `, priced in ${c.billedIn} by this update` : ', not priced in the new currency: item left alone'
      }`;
    })
  );
}
