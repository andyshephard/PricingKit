import { NextResponse } from 'next/server';
import { ApiError } from '@/lib/utils/api-error';
import { REGION_CURRENCY_CHANGED } from '@/lib/google-play/region-currencies';
import { PRICE_OUT_OF_RANGE } from '@/lib/google-play/price-range';
import { BELOW_STORE_MINIMUM } from '@/lib/pricing/play-price-ranges';

/**
 * Refusals the Google write helpers raise themselves (before sending anything), or
 * rewrite from Google's own (PRICE_OUT_OF_RANGE quotes Google's capped message);
 * safe to show
 */
const OWN_REFUSALS = new Set([REGION_CURRENCY_CHANGED, 'NO_REGIONS_VERSION', PRICE_OUT_OF_RANGE, BELOW_STORE_MINIMUM]);

/**
 * A Google price write that PricingKit refused before sending (a region whose
 * billing currency changed, no regions version, a price below Google's
 * published minimum) or that Google refused as out
 * of a region's price range, as JSON with its status and
 * the regions concerned; undefined for any other error.
 */
export function googleWriteRefusalResponse(error: unknown): NextResponse | undefined {
  if (!(error instanceof ApiError) || typeof error.code !== 'string' || !OWN_REFUSALS.has(error.code)) return undefined;
  const regions = (error.details as { regions?: unknown } | undefined)?.regions;
  return NextResponse.json(
    { error: error.message, code: error.code, ...(Array.isArray(regions) ? { regions } : {}) },
    { status: error.status }
  );
}
