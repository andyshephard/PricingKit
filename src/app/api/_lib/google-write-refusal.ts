import { NextResponse } from 'next/server';
import { ApiError } from '@/lib/utils/api-error';
import { REGION_CURRENCY_CHANGED } from '@/lib/google-play/region-currencies';

/** Refusals the Google write helpers raise themselves before sending anything; their messages are ours and safe to show */
const OWN_REFUSALS = new Set([REGION_CURRENCY_CHANGED, 'NO_REGIONS_VERSION']);

/**
 * A Google price write that PricingKit refused before sending (a region whose
 * billing currency changed, no regions version) as JSON with its status and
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
