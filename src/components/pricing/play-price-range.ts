// Google Play's published price ranges in the web bulk flows
// (lib/pricing/play-price-ranges.ts): a region whose new price is below its
// minimum is left out of what is sent; above the listed maximum, or priced in
// another currency than the table lists, it is sent with a warning.

import { checkPlayPriceRange, moneyToDecimal } from '@/lib/pricing';
import type { Money } from '@/lib/google-play/types';

function check(regionCode: string, price: Money) {
  try {
    return checkPlayPriceRange(regionCode, price.currencyCode, moneyToDecimal(price.units, price.nanos));
  } catch {
    return { status: 'unknown' as const, region: regionCode };
  }
}

/** A Google Play preview row's range note, if any (shown under the new price) */
export function playPriceRangeWarnings(row: { regionCode: string; price: Money; error?: unknown }): string[] {
  if (row.error) return [];
  const result = check(row.regionCode, row.price);
  if (result.status === 'belowMinimum') return [`${result.message}: this region is skipped`];
  if (result.status === 'aboveMaximum' || result.status === 'otherCurrency') return [result.message];
  return [];
}

/** Splits prices into those sent and those below Google Play's published minimum (with the reason) */
export function dropBelowPlayMinimum(prices: Record<string, Money>): { kept: Record<string, Money>; skipped: Array<{ regionCode: string; message: string }> } {
  const kept: Record<string, Money> = {};
  const skipped: Array<{ regionCode: string; message: string }> = [];
  for (const [regionCode, price] of Object.entries(prices)) {
    const result = check(regionCode, price);
    if (result.status === 'belowMinimum') skipped.push({ regionCode, message: result.message });
    else kept[regionCode] = price;
  }
  return { kept, skipped };
}

/**
 * /api/bulk preview notes on the ranges, one line each: regions skipped as
 * below the minimum, and regions changed above the listed maximum or whose
 * range wasn't checked
 */
export function bulkPriceRangeLines(
  results: ReadonlyArray<{
    id: string;
    basePlanId?: string;
    success: boolean;
    skippedRegions?: ReadonlyArray<{ regionCode: string; reason: string; code?: string }>;
    warnings?: ReadonlyArray<{ regionCode: string; code: string; message: string }>;
  }>
): string[] {
  return results.flatMap((r) => {
    const label = `${r.id}${r.basePlanId ? ` · ${r.basePlanId}` : ''}`;
    return [
      ...(r.skippedRegions ?? []).filter((s) => s.code === 'BELOW_STORE_MINIMUM').map((s) => `${label} · skipped: ${s.reason}`),
      ...(r.success ? (r.warnings ?? []) : []).map((w) => `${label} · ${w.message}`),
    ];
  });
}
