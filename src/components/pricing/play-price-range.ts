// Google Play's published price ranges in the web bulk flows
// (lib/pricing/play-price-ranges.ts): a new price below its region's minimum
// is raised to the minimum before the review (so the review shows, and Apply
// sends, the raised price); above the listed maximum it is sent unchanged.
// Both get a warning. A region is never left out for its range.

import { toast } from 'sonner';
import { fitPlayPriceRange, type PlayPriceRangeWarning } from '@/lib/pricing';
import type { Money } from '@/lib/google-play/types';

/** A Google Play preview row's range note, if any (shown under the new price) */
export function playPriceRangeWarnings(row: { regionCode: string; price: Money; error?: unknown }): string[] {
  if (row.error) return [];
  const { warning } = fitPlayPriceRange(row.regionCode, row.price);
  return warning ? [warning.message] : [];
}

/** The prices to send: each raised to Google Play's published minimum when below it, with the regions raised */
export function raiseToPlayMinimum(prices: Record<string, Money>): { prices: Record<string, Money>; raised: PlayPriceRangeWarning[] } {
  const out: Record<string, Money> = {};
  const raised: PlayPriceRangeWarning[] = [];
  for (const [regionCode, price] of Object.entries(prices)) {
    const fitted = fitPlayPriceRange(regionCode, price);
    out[regionCode] = fitted.price;
    if (fitted.warning?.code === 'RAISED_TO_STORE_MINIMUM') raised.push(fitted.warning);
  }
  return { prices: out, raised };
}

/** /api/bulk preview notes on the ranges, one line each, for items that will be written: prices raised to the minimum, or above the maximum */
export function bulkPriceRangeLines(
  results: ReadonlyArray<{
    id: string;
    basePlanId?: string;
    success: boolean;
    warnings?: ReadonlyArray<{ regionCode: string; code: string; message: string }>;
  }>
): string[] {
  return results.flatMap((r) => {
    const label = `${r.id}${r.basePlanId ? ` · ${r.basePlanId}` : ''}`;
    // Only the range notes: currency conversions (CURRENCY_CONVERTED) are listed with the currency changes
    return (r.success ? (r.warnings ?? []) : []).filter((w) => w.code === 'RAISED_TO_STORE_MINIMUM' || w.code === 'ABOVE_STORE_MAXIMUM').map((w) => `${label} · ${w.message}`);
  });
}

/**
 * A Google Play product or base plan save answers `warnings` when the route
 * raised a price to Google Play's minimum or sent one above the listed
 * maximum: shown as a toast, since the editor showed the price it typed.
 */
export function toastPlayPriceRangeWarnings(response: unknown): void {
  const warnings = (response as { warnings?: unknown } | null)?.warnings;
  if (!Array.isArray(warnings)) return;
  const messages = warnings.flatMap((w) => (typeof (w as { message?: unknown })?.message === 'string' ? [(w as { message: string }).message] : []));
  if (messages.length === 0) return;
  toast.warning(`Google Play price range: ${messages.length} region${messages.length !== 1 ? 's' : ''}`, { description: messages.join('; ') });
}
