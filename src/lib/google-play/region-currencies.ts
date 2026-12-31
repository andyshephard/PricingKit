// Region billing currencies, from Play's live data. Play moves a region to a
// new billing currency now and then (Argentina ARS -> USD at regions version
// 2025/03). A price stored in the old currency then fails every PATCH that
// sends it back at the current regions version with Google's raw "Invalid
// currency for region code AR ...". Nothing here is hard-coded: the current
// currency of each region comes from a price conversion (read-only POST).

import { convertRegionPrices, type ConvertRegionPricesResponse } from './pricing';
import { ApiError } from '../utils/api-error';
import type { TokenSource } from '../token-source';
import type { RequestContext } from '../utils/request-budget';
import type { StoreExchangeRates } from '../pricing/strategies';
import { playTaxFactor } from '../pricing/local-tax';

/** Play's current regions version and each region's billing currency in it */
export interface LiveRegions {
  version?: string;
  /** alpha-2 -> ISO 4217 */
  currencies: Record<string, string>;
  /**
   * Play's own conversion out of US dollars per region (alpha-2), tax taken
   * out: the store rate a pricing strategy uses for a currency without a live
   * exchange rate. Regions whose conversion can't be read get none.
   */
  usdRates?: StoreExchangeRates['regions'];
  /**
   * Each region's local tax factor from the same conversion (PRI-265):
   * price / (price - taxAmount), tax in the price currency only. Regions
   * without a usable figure get none.
   */
  taxFactors?: Record<string, number>;
}

/**
 * The USD amount converted to read the regions: large enough that Play's
 * per-country price patterns (charm endings) barely move the derived rate
 * (USD 1 -> EUR 0.99 would be 7% off; USD 100 -> EUR 92.99 is 0.1%).
 */
export const PLAY_RATE_PROBE_USD = 100;

function moneyNumber(money: { units?: string; nanos?: number } | undefined): number {
  return Number(money?.units ?? '0') + (money?.nanos ?? 0) / 1e9;
}

export const REGION_CURRENCY_CHANGED = 'REGION_CURRENCY_CHANGED';

/** The regions version and billing currencies a price conversion reports */
export function liveRegionsFrom(response: ConvertRegionPricesResponse | undefined, usdAmount?: number): LiveRegions {
  const currencies: Record<string, string> = {};
  const usdRates: NonNullable<LiveRegions['usdRates']> = {};
  const taxFactors: Record<string, number> = {};
  for (const [key, converted] of Object.entries(response?.convertedRegionPrices ?? {})) {
    const region = typeof converted?.regionCode === 'string' && converted.regionCode ? converted.regionCode : key;
    const currency = converted?.price?.currencyCode;
    if (typeof currency === 'string' && /^[A-Z]{3}$/.test(currency)) {
      currencies[region] = currency;
      // Play's price is tax inclusive: take its tax out (same currency only) for a plain conversion rate
      const tax = converted.taxAmount;
      if (usdAmount && (!tax || tax.currencyCode === currency)) {
        const unitsPerUsd = (moneyNumber(converted.price) - moneyNumber(tax)) / usdAmount;
        if (Number.isFinite(unitsPerUsd) && unitsPerUsd > 0) usdRates[region] = { currency, unitsPerUsd };
      }
      // No taxAmount at all is no figure (unconfirmed whether Play omits a zero tax), never "no tax"
      if (tax && tax.currencyCode === currency) {
        const factor = playTaxFactor(moneyNumber(converted.price), moneyNumber(tax));
        if (factor !== undefined) taxFactors[region] = factor;
      }
    }
  }
  const version = response?.regionVersion?.version;
  return { ...(typeof version === 'string' && version ? { version } : {}), currencies, ...(Object.keys(usdRates).length > 0 ? { usdRates } : {}), ...(Object.keys(taxFactors).length > 0 ? { taxFactors } : {}) };
}

/** One read-only price conversion (USD 100): Play's current regions version, every region's currency and Play's USD rate for it */
export async function fetchLiveRegions(tokens: TokenSource, packageName: string, ctx: RequestContext = {}): Promise<LiveRegions> {
  return liveRegionsFrom(await convertRegionPrices(tokens, packageName, { currencyCode: 'USD', units: String(PLAY_RATE_PROBE_USD) }, ctx), PLAY_RATE_PROBE_USD);
}

interface PricedRegion {
  regionCode?: string;
  price?: { currencyCode?: string; units?: string; nanos?: number };
}

export interface RegionCurrencyMismatch {
  region: string;
  /** The currency Play bills the region in now */
  expected: string;
  /** The price the write would send */
  price: { currencyCode: string; units?: string; nanos?: number };
}

/** Regions whose price is in a currency other than the one Play bills them in now (regions Play doesn't list are not judged) */
export function regionCurrencyMismatches(configs: PricedRegion[], live: LiveRegions): RegionCurrencyMismatch[] {
  const out: RegionCurrencyMismatch[] = [];
  for (const config of configs) {
    const region = config.regionCode;
    const currency = config.price?.currencyCode;
    if (!region || !currency) continue;
    const expected = live.currencies[region];
    if (expected && expected !== currency) out.push({ region, expected, price: { ...config.price, currencyCode: currency } });
  }
  return out.sort((a, b) => a.region.localeCompare(b.region));
}

function formatMoney(price: { currencyCode: string; units?: string; nanos?: number }): string {
  const units = price.units ?? '0';
  const nanos = price.nanos ?? 0;
  if (!nanos) return `${price.currencyCode} ${units}`;
  const fraction = String(Math.abs(nanos)).padStart(9, '0').replace(/0+$/, '');
  return `${price.currencyCode} ${units}.${fraction}`;
}

/**
 * Refuse a write that would send a region in a currency Play no longer bills
 * it in (409 REGION_CURRENCY_CHANGED, nothing written), naming each region:
 * - regions in `changed` (the caller's new prices) must be in the new currency;
 * - regions sent back as fetched need a price in the new currency first. That
 *   price is never invented here: the user sets it (product page, or a plan).
 */
export function assertRegionCurrencies(configs: PricedRegion[], live: LiveRegions, changed: ReadonlySet<string>): void {
  const mismatches = regionCurrencyMismatches(configs, live);
  if (mismatches.length === 0) return;
  const parts = mismatches.map((m) =>
    changed.has(m.region)
      ? `${m.region} is billed in ${m.expected} now, but its new price is in ${m.price.currencyCode}`
      : `${m.region}: billing now in ${m.expected} (was ${formatMoney(m.price)})`
  );
  const untouched = mismatches.filter((m) => !changed.has(m.region)).map((m) => m.region);
  const next = untouched.length > 0
    ? ` Set a price in the new currency for ${untouched.join(', ')} first (or in this same edit): review the currency change on the product page or plan it with pricingkit plan.`
    : ' Give the new price in the currency Play bills the region in now.';
  throw new ApiError(`${REGION_CURRENCY_CHANGED}: Google Play changed the billing currency of ${mismatches.map((m) => m.region).join(', ')}. ${parts.join('; ')}. Nothing was written.${next}`, {
    status: 409,
    code: REGION_CURRENCY_CHANGED,
    platform: 'google',
    retryable: false,
    details: { regions: mismatches.map((m) => ({ region: m.region, expected: m.expected, currency: m.price.currencyCode })) },
  });
}

const INVALID_CURRENCY = /Invalid currency for region code ([A-Z]{2})\b[^.]*?(?:version ([0-9]{4}\/[0-9]{2}))?\.?\s*Expected ([A-Z]{3}) but got ([A-Z]{3})/;

/**
 * Google's own refusal ("Invalid currency for region code AR at the specified
 * regions version 2025/03. Expected USD but got ARS.") as REGION_CURRENCY_CHANGED
 * naming the region. Anything else is returned unchanged.
 */
export function explainInvalidCurrency(error: unknown): unknown {
  const message = error instanceof Error ? error.message : '';
  const match = INVALID_CURRENCY.exec(message);
  if (!match) return error;
  const [, region, version, expected, got] = match;
  return new ApiError(
    `${REGION_CURRENCY_CHANGED}: Google Play bills ${region} in ${expected}${version ? ` at regions version ${version}` : ''}, but the price sent is in ${got}. Nothing was written. Set a price in ${expected} for ${region} (review the currency change on the product page or plan it with pricingkit plan), then retry.`,
    { status: 409, code: REGION_CURRENCY_CHANGED, platform: 'google', retryable: false, details: { regions: [{ region, expected, currency: got }] }, cause: error }
  );
}
