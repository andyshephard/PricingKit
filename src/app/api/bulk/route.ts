import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { requireGoogleAuth, storeRefusedTokenResponse } from '@/middleware/auth';
import {
  getInAppProduct,
  updateInAppProductPrices,
  calculateNewPrice,
} from '@/lib/google-play/products';
import {
  getSubscription,
  updateBasePlanPrices,
} from '@/lib/google-play/subscriptions';
import type { Money, RegionalBasePlanConfig } from '@/lib/google-play/types';
import { fetchLiveRegions, REGION_CURRENCY_CHANGED, type LiveRegions } from '@/lib/google-play/region-currencies';
import { toApiError } from '@/lib/utils/api-error';
import { GOOGLE_REFUSED_TOKEN_MESSAGE, googleRefusedTokenResponse, isGoogleRefusedToken } from '@/app/api/_lib/google-error';
import { RequestBudget } from '@/lib/utils/request-budget';
import { rejectCrossSite, readJsonBody, LARGE_BODY_LIMIT } from '@/lib/request-guard';
import {
  amountInCurrency,
  convertAmount,
  convertFixedAmount,
  CONVERTED_FIXED_PRICE,
  CURRENCY_CONVERTED,
  CONVERTED_PRICE_ADJUSTED,
  decimalToMoney,
  moneyToDecimal,
  normalizeDecimal,
  roundDecimal,
  currencyScale,
  type Decimal,
  exchangeRateFor,
  exchangeRateSourceLabel,
  exchangeRateSourcesLabel,
  type ExchangeRateOptions,
  type ExchangeRateSource,
  FIXED_CONVERSION_ROUNDINGS,
  fitPlayPriceRange,
  formatRate,
  smallestPriceEnding,
  MISSING_EXCHANGE_RATE,
  type FixedConversionRounding,
  type PlayPriceRangeWarning,
} from '@/lib/pricing';
import { getExchangeRates, type ExchangeRatesData } from '@/lib/exchange-rates/client';
import { currencyCodeSchema, googlePlayBasePlanIdSchema, googlePlaySkuSchema, regionCodeSchema } from '@/lib/validation';

// POST /api/bulk: one operation (percentage, fixed price, round) on the
// existing prices of several Google Play products or base plans.
//
// Two steps, so nothing is written that wasn't shown:
// 1. { ..., dryRun: true } reads the products and returns, per product or
//    base plan, every region's current price (`oldPrice`) and the price the
//    operation gives (`newPrice`). Nothing is written.
// 2. The same request with `expectedPrices` ({ "<id>" or "<id>/<basePlanId>":
//    { "<region>": "<oldPrice from the preview>" } }) writes an item only if
//    every region it changes is listed there at exactly its current price.
//    A region is never skipped for this: an item with a region whose price
//    changed since the preview (PRICE_CHANGED), or that the preview didn't
//    list (NOT_PREVIEWED), is held back whole, nothing written for it, and
//    its result carries `needsReview: true`, `reviewRegions` (what differs)
//    and the item's fresh `changes`. The bulk modal previews those items
//    again, shows the review once more and writes them once confirmed.
//
// "fixed" sets one amount in one currency (`currency`). A region billed in
// another currency (or one Play has moved to another currency) gets the amount
// converted into its billing currency with the day's exchange rates
// (getExchangeRates); a currency without a live rate (or no live rates at
// all) uses Google Play's own conversion (`LiveRegions.usdRates`, read with
// the billing currencies), then PricingKit's built-in fallback rates. The
// amount is rounded by `operation.rounding` (nearest-99 by default, round-up,
// nearest-x9, round-up-x9, or none: only to the currency's decimals), then fitted to Play's price range
// like every other new price. Each converted region carries a
// CONVERTED_FIXED_PRICE warning with the rate and its source. A non-zero
// amount never converts to 0 (at least the currency's smallest unit), and a
// conversion below the smallest price ending (USD 0.99, JPY 1, XOF 100) is
// rounded up to the currency's decimals instead of jumping to it; either adds
// a CONVERTED_PRICE_ADJUSTED warning (PRI-203). No region is
// skipped for its currency: only with no rate anywhere is the whole item
// refused (MISSING_EXCHANGE_RATE, nothing written), never priced at 1.0. The
// preview answers `exchangeRates.used` (per "<region>:<currency>" the rates
// and sources it converted with); a write that converts must send it back
// (`exchangeRatesUsed`), and an item whose conversions would use other rates
// or sources than the preview's is refused (RATES_CHANGED: preview again).
//
// The previewed prices are checked twice: against this request's read, and
// again by the write helper against its own fresh read just before the PATCH
// (`expected`), so a price changed in between refuses the write
// (PRICE_CHANGED, also `needsReview`). Items are deduplicated on product / base plan, so no base
// plan is written twice in one request; what was dropped is listed in
// `duplicates`.
//
// Play's live billing currency per region is read once per request (one
// read-only price conversion). A region whose stored price is in a currency
// Play no longer bills it in (AR: ARS -> USD) is flagged in the preview
// (`currencyChanges`) and never skipped (board decision 2026-12-14): for a
// percentage or rounding its stored old-currency price is converted into the
// new currency through the same rates as a fixed price (live, Play's
// conversion, fallback), then the operation applies; the region carries a
// CURRENCY_CONVERTED warning and joins `exchangeRates.used`, so a write at
// other rates is refused (RATES_CHANGED). With no rate anywhere the item is
// refused (MISSING_EXCHANGE_RATE). An item that keeps such a region in the old
// currency (not a target region) is refused up front (REGION_CURRENCY_CHANGED),
// since Play refuses every write that sends it back.
//
// Each new price is checked against Google Play's published price range for
// its region (lib/pricing/play-price-ranges.ts): below the minimum it is
// raised to the minimum (RAISED_TO_STORE_MINIMUM), so the preview's
// `newPrice` (and the write) carry the raised price; above the maximum it is
// kept (ABOVE_STORE_MAXIMUM: the account may have Google's raised limit). A
// region is never skipped for its range. Notes are listed per item
// (`warnings`); a price in another currency than the table's isn't checked.
//
// Google refusing the access token (a store 401) stops the run at once, with
// or without stopOnFailure: every later request would be refused too. The
// answer is then 401 STORE_REFUSED_TOKEN (so the browser shows the Connect
// prompt; a write is never retried on it) with the usual summary and per-item
// results in the body, so what was already written before the refusal is still
// shown. Google's own message is never passed on.

type SkippedRegion = {
  regionCode: string;
  reason: string;
  code?: 'NO_PRICE';
};

/** A region of a held-back item that has to be reviewed again before it is written */
type ReviewRegion = {
  regionCode: string;
  /** PRICE_CHANGED: its price isn't the previewed one; NOT_PREVIEWED: the preview didn't list it */
  code: 'PRICE_CHANGED' | 'NOT_PREVIEWED';
  /** The price the preview showed (PRICE_CHANGED) */
  previewed?: string;
  /** Its price now, and what this update would make it */
  oldPrice: string;
  newPrice: string;
};

/**
 * A price converted into the region's billing currency: a fixed price
 * (CONVERTED_FIXED_PRICE), or the stored old-currency price of a region Play
 * moved to a new currency before a percentage or rounding (CURRENCY_CONVERTED)
 */
type ConversionWarning = {
  regionCode: string;
  code: typeof CONVERTED_FIXED_PRICE | typeof CURRENCY_CONVERTED;
  message: string;
  /** Units of the region's currency per unit of the converted price's currency */
  rate: number;
  /** Where the rates came from: the live exchange rates, Play's own conversion, or the fallback table (the least direct of the two currencies') */
  source: ExchangeRateSource;
  from: string;
  to: string;
};

/** A converted price that isn't the plain rounding of the conversion: a 0 lifted to the smallest unit, or kept below a price ending */
type ConversionAdjustedWarning = { regionCode: string; code: typeof CONVERTED_PRICE_ADJUSTED; message: string };

/** A region that is written, with something to know about its new price */
type RegionWarning = PlayPriceRangeWarning | ConversionWarning | ConversionAdjustedWarning;

/** A region Play now bills in another currency than its stored price's */
type CurrencyChange = {
  regionCode: string;
  /** The currency Play bills the region in now */
  billedIn: string;
  /** The stored price, still in the old currency ("ARS 9999") */
  storedPrice: string;
  /** Whether this update gives it a price in the new currency */
  priced: boolean;
};

const NO_EXISTING_PRICE = 'No existing price in this region (bulk update only changes existing prices)';
const PRICE_CHANGED = 'PRICE_CHANGED';
/** The item's message when it is held back for review */
function heldForReview(regions: ReviewRegion[]): string {
  const changed = regions.filter((r) => r.code === 'PRICE_CHANGED').map((r) => r.regionCode);
  const unseen = regions.filter((r) => r.code === 'NOT_PREVIEWED').map((r) => r.regionCode);
  return `${PRICE_CHANGED}: ${[
    changed.length > 0 ? `the price changed since the preview in ${changed.join(', ')}` : '',
    unseen.length > 0 ? `${unseen.join(', ')} ${unseen.length === 1 ? 'was' : 'were'} not in the preview` : '',
  ]
    .filter(Boolean)
    .join('; ')}. Nothing was written for this item: review its new prices, then apply again.`;
}
const SKIPPED_AFTER_FAILURE = 'Skipped due to earlier failure (stopOnFailure)';
const SKIPPED_AFTER_REFUSAL = 'Skipped: Google Play refused the access token';
const RATES_CHANGED = 'RATES_CHANGED: the exchange rates changed since the preview, so converted prices would differ from it; preview again. Nothing was written.';

/** The refusal for an item with regions a price can't be converted for (grouped by the currency converted from) */
function missingRateError(regions: RegionPlan['unconvertible'], options: ExchangeRateOptions): string {
  const froms = [...new Set(regions.map((r) => r.from))];
  const parts = froms.map(
    (from) =>
      `${from} for ${regions
        .filter((r) => r.from === from)
        .map((r) => `${r.regionCode} (${r.currency})`)
        .join(', ')}`
  );
  return `${MISSING_EXCHANGE_RATE}: no exchange rate to convert ${parts.join('; ')} in ${exchangeRateSourcesLabel(options)}. Set those prices in their own currency. Nothing was written.`;
}

/**
 * Sanity limit for a "fixed" amount, in the operation's own currency: far above
 * any store price (IDR, VND and KRW prices run to millions) and well inside
 * Play's int64 `units`.
 */
const MAX_FIXED_PRICE = 1_000_000_000;

const bulkOperationSchema = z
  .object({
    type: z.enum(['fixed', 'percentage', 'round']),
    /** A percentage for "percentage" (-99..10000), an amount in `currency` for "fixed" (0..MAX_FIXED_PRICE) */
    value: z.number().finite().optional(),
    /** Required for "fixed": the currency of `value` */
    currency: currencyCodeSchema.optional(),
    roundTo: z.number().min(0, 'Round-to value must be non-negative').max(0.99, 'Round-to value must be at most 0.99').optional(),
    /** "fixed" only: how an amount converted into another billing currency is rounded (default nearest-99) */
    rounding: z.enum(FIXED_CONVERSION_ROUNDINGS).optional(),
  })
  .superRefine((op, ctx) => {
    if (op.type === 'fixed') {
      if (op.value === undefined || op.value < 0) ctx.addIssue({ code: 'custom', path: ['value'], message: 'A fixed price must be 0 or more' });
      else if (op.value > MAX_FIXED_PRICE) ctx.addIssue({ code: 'custom', path: ['value'], message: `A fixed price cannot exceed ${MAX_FIXED_PRICE}` });
      if (!op.currency) ctx.addIssue({ code: 'custom', path: ['currency'], message: 'A fixed price needs its currency; other currencies get it converted' });
      // More decimals than the currency has is refused, never rounded
      else if (op.value !== undefined && op.value >= 0) {
        const fixed = amountInCurrency(op.value, op.currency);
        if ('error' in fixed) ctx.addIssue({ code: 'custom', path: ['value'], message: fixed.error });
      }
    }
    if (op.type === 'percentage') {
      if (op.value === undefined) ctx.addIssue({ code: 'custom', path: ['value'], message: 'A percentage change needs a value' });
      else if (op.value < -99) ctx.addIssue({ code: 'custom', path: ['value'], message: 'Percentage cannot reduce price by more than 99%' });
      else if (op.value > 10000) ctx.addIssue({ code: 'custom', path: ['value'], message: 'Percentage cannot exceed 10000' });
    }
  });

const bulkUpdateSchema = z.object({
  items: z
    .array(
      z.object({
        type: z.enum(['product', 'subscription']),
        id: googlePlaySkuSchema,
        basePlanId: googlePlayBasePlanIdSchema.optional(),
      })
    )
    .min(1, 'At least one item is required')
    .max(100, 'Maximum 100 items per bulk update'),
  operation: bulkOperationSchema,
  targetRegions: z
    .array(regionCodeSchema)
    .min(1, 'At least one target region is required')
    .max(200, 'Maximum 200 target regions per bulk update')
    .transform((regions) => [...new Set(regions)]),
  stopOnFailure: z.boolean().optional().default(false),
  dryRun: z.boolean().optional().default(false),
  /** Required unless dryRun: the preview's oldPrice per item and region */
  expectedPrices: z.record(z.string().max(320), z.record(regionCodeSchema, z.string().max(64))).optional(),
  /** A write that converts a fixed price: the preview's `exchangeRates.used` */
  exchangeRatesUsed: z
    .record(z.string().regex(/^[A-Z0-9]{2,3}:[A-Z]{3}$/), z.string().max(160))
    .refine((used) => Object.keys(used).length <= 1000, 'Too many exchange rates')
    .optional(),
});

type BulkOperation = z.infer<typeof bulkOperationSchema>;

/** A Money as "<currency> <exact decimal>", e.g. "USD 9.99"; never through floating point */
function formatMoney(money: Money): string {
  const nanos = money.nanos ? String(money.nanos).padStart(9, '0').replace(/0+$/, '') : '';
  return `${money.currencyCode} ${money.units}${nanos ? `.${nanos}` : ''}`;
}

interface RegionPlan {
  changes: Array<{ regionCode: string; oldPrice: string; newPrice: string; price: Money; current: Money; converted?: RateUsed }>;
  skippedRegions: SkippedRegion[];
  warnings: RegionWarning[];
  /** Regions a price can't be converted for (no exchange rate; `currency` is the one without): the item is refused */
  unconvertible: Array<{ regionCode: string; currency: string; from: string }>;
}

/** Exchange rates for converting a fixed price, or the old-currency price of a region Play moved to a new currency */
interface Conversion {
  /** The day's live rates, when they could be read */
  rates?: ExchangeRatesData;
  /** Then Google Play's own conversion (`LiveRegions.usdRates`), then the fallback table */
  options: ExchangeRateOptions;
  rounding: FixedConversionRounding;
}

/**
 * The rates one converted region used, as `exchangeRates.used` reports them:
 * key "<region>:<currency>", value both currencies' units per USD and sources
 * ("0.9/150|USD:live@1765670400|JPY:store"). A write compares them exactly.
 */
interface RateUsed {
  key: string;
  value: string;
  /** A non-USD currency's rate came from the live table */
  live: boolean;
}

const SOURCE_RANK: Record<ExchangeRateSource, number> = { live: 0, store: 1, fallback: 2 };

const ROUNDING_LABEL: Record<FixedConversionRounding, string> = {
  'nearest-99': 'rounded to the nearest price ending',
  'round-up': 'rounded up to a price ending',
  'nearest-x9': 'rounded to the nearest price ending in 9',
  'round-up-x9': 'rounded up to a price ending in 9',
  none: "rounded to the currency's decimals",
};

/** The date (UTC) Open Exchange Rates published the rates */
const ratesDate = (rates: ExchangeRatesData) => {
  const at = new Date(rates.timestamp * 1000);
  return Number.isNaN(at.getTime()) ? 'unknown date' : at.toISOString().slice(0, 10);
};

/** The billing currency Play has moved the region to, if its stored price is in another one */
function changedCurrency(regionCode: string, current: Money | undefined, live: LiveRegions | undefined): string | undefined {
  const billedIn = live?.currencies[regionCode];
  return current?.currencyCode && billedIn && billedIn !== current.currencyCode ? billedIn : undefined;
}

/** Money for an exact Decimal amount (at most 9 fraction digits, Play's nanos) */
function moneyOf(currencyCode: string, amount: Decimal): Money {
  return { currencyCode, ...decimalToMoney(roundDecimal(amount, 9, 'half-up')) };
}

/** A converted amount for a warning: the currency's decimals, at least 4 ("USD 9.999") */
const normalizeShown = (amount: Decimal, currency: string) => normalizeDecimal(roundDecimal(amount, Math.max(currencyScale(currency), 4), 'half-up'));

/** "AR: billing now in USD (was ARS 9999)" */
const billingNowIn = (regionCode: string, billedIn: string, current: Money) =>
  `${regionCode}: billing now in ${billedIn} (was ${formatMoney(current)})`;

/** What the operation does to each target region of one product or base plan */
function planRegions(
  prices: Record<string, Money | undefined>,
  targetRegions: string[],
  operation: BulkOperation,
  live: LiveRegions | undefined,
  conversion: Conversion
): RegionPlan {
  const plan: RegionPlan = { changes: [], skippedRegions: [], warnings: [], unconvertible: [] };
  /** Plans the new price, raised to Google's published minimum for the region when below it */
  const change = (regionCode: string, current: Money, computed: Money, converted?: ConversionWarning, rateUsed?: RateUsed, adjusted?: ConversionAdjustedWarning) => {
    const { price, warning } = fitPlayPriceRange(regionCode, computed);
    if (converted) plan.warnings.push(converted);
    if (adjusted) plan.warnings.push(adjusted);
    if (warning) plan.warnings.push(warning);
    plan.changes.push({ regionCode, oldPrice: formatMoney(current), newPrice: formatMoney(price), price, current, ...(rateUsed ? { converted: rateUsed } : {}) });
  };
  /**
   * Each currency's rate on its own (live, else Play's conversion, else the
   * fallback table): the rates, how the warning names them and what
   * `exchangeRates.used` pins. Undefined (and the region unconvertible) when a
   * currency has no rate anywhere.
   */
  const rates = (regionCode: string, from: string, to: string) => {
    const fromRate = exchangeRateFor(from, undefined, conversion.rates, conversion.options);
    const toRate = exchangeRateFor(to, regionCode, conversion.rates, conversion.options);
    if (!fromRate || !toRate) {
      plan.unconvertible.push({ regionCode, currency: fromRate ? to : from, from });
      return undefined;
    }
    const used = [
      { currency: from, ...fromRate },
      { currency: to, ...toRate },
    ].filter((r) => r.currency !== 'USD');
    const live = used.some((r) => r.source === 'live');
    /** "exchange rates of 2025-12-14", "no live exchange rate for BRL; Google Play's own price conversion" */
    const sources = [
      ...(live && conversion.rates ? [`exchange rates of ${ratesDate(conversion.rates)}`] : []),
      ...used
        .filter((r) => r.source !== 'live')
        .map((r) => `no live exchange rate for ${r.currency}; ${exchangeRateSourceLabel(r.source, conversion.options)}`),
    ];
    const tag = (currency: string, source: ExchangeRateSource) =>
      currency === 'USD' ? 'USD' : `${currency}:${source === 'live' ? `live@${conversion.rates?.timestamp}` : source}`;
    return {
      fromRate,
      toRate,
      sources: sources.join('; '),
      source: [fromRate.source, toRate.source].reduce((a, b) => (SOURCE_RANK[b] > SOURCE_RANK[a] ? b : a)),
      rateUsed: {
        key: `${regionCode}:${to}`,
        value: `${fromRate.rate}/${toRate.rate}|${tag(from, fromRate.source)}|${tag(to, toRate.source)}`,
        live,
      } satisfies RateUsed,
    };
  };
  /** The fixed price in `billedIn`: the amount itself, or converted with the day's rates */
  const fixed = (regionCode: string, current: Money, billedIn: string) => {
    const from = operation.currency!;
    if (billedIn === from) {
      change(regionCode, current, calculateNewPrice({ ...current, currencyCode: billedIn }, operation));
      return;
    }
    const amount = amountInCurrency(operation.value!, from);
    if ('error' in amount) throw new Error(amount.error); // refused by the schema already
    const r = rates(regionCode, from, billedIn);
    if (!r) return;
    const result = convertFixedAmount(amount.amount, from, billedIn, { [from]: r.fromRate.rate, [billedIn]: r.toRate.rate }, conversion.rounding);
    if ('error' in result) throw new Error(result.error); // both rates resolved above
    const computed: Money = { currencyCode: billedIn, ...decimalToMoney(result.amount) };
    const converted = `${regionCode}: ${from} ${amount.amount} converted to ${billedIn}`;
    const adjusted: ConversionAdjustedWarning | undefined =
      result.adjustment === 'SMALLEST_UNIT'
        ? { regionCode, code: CONVERTED_PRICE_ADJUSTED, message: `${converted} rounds to 0, so it is set to ${formatMoney(computed)}, the currency's smallest unit` }
        : result.adjustment === 'BELOW_PRICE_ENDING'
          ? {
              regionCode,
              code: CONVERTED_PRICE_ADJUSTED,
              message: `${converted} is below the smallest price ending (${billedIn} ${smallestPriceEnding(billedIn, conversion.rounding)}), so it is rounded up to the decimals instead: ${formatMoney(computed)}`,
            }
          : undefined;
    change(
      regionCode,
      current,
      computed,
      {
        regionCode,
        code: CONVERTED_FIXED_PRICE,
        message: `${regionCode}: ${from} ${amount.amount} converted to ${billedIn} at ${formatRate(result.rate)} ${billedIn} per ${from} (${r.sources}), ${ROUNDING_LABEL[conversion.rounding]}: ${formatMoney(computed)}`,
        rate: result.rate,
        source: r.source,
        from,
        to: billedIn,
      },
      r.rateUsed,
      adjusted
    );
  };
  /**
   * A percentage or rounding of a region Play moved to `billedIn` (board
   * decision 2026-12-14: never skipped): the stored old-currency price
   * converted exactly, then the operation applied in the new currency
   */
  const moved = (regionCode: string, current: Money, billedIn: string) => {
    const from = current.currencyCode;
    const r = rates(regionCode, from, billedIn);
    if (!r) return;
    const exact = convertAmount(moneyToDecimal(current.units, current.nanos), from, billedIn, [
      { rates: { [from]: r.fromRate.rate, [billedIn]: r.toRate.rate }, source: r.sources },
    ]);
    if (!exact) throw new Error(MISSING_EXCHANGE_RATE); // both rates resolved above
    const computed = calculateNewPrice(moneyOf(billedIn, exact.converted), operation);
    const rate = r.toRate.rate / r.fromRate.rate;
    change(
      regionCode,
      current,
      computed,
      {
        regionCode,
        code: CURRENCY_CONVERTED,
        message: `${billingNowIn(regionCode, billedIn, current)}: converted to ${billedIn} ${normalizeShown(exact.converted, billedIn)} at ${formatRate(rate)} ${billedIn} per ${from} (${r.sources}), then the ${
          operation.type === 'round' ? 'rounding' : 'percentage'
        } applied: ${formatMoney(computed)}`,
        rate,
        source: r.source,
        from,
        to: billedIn,
      },
      r.rateUsed
    );
  };
  for (const regionCode of targetRegions) {
    const current = prices[regionCode];
    if (!current) {
      plan.skippedRegions.push({ regionCode, reason: NO_EXISTING_PRICE, code: 'NO_PRICE' });
      continue;
    }
    const billedIn = changedCurrency(regionCode, current, live);
    if (operation.type === 'fixed') {
      // Priced in the currency Play bills the region in now (which replaces an old currency's price)
      fixed(regionCode, current, billedIn ?? current.currencyCode);
      continue;
    }
    if (billedIn) {
      moved(regionCode, current, billedIn);
      continue;
    }
    change(regionCode, current, calculateNewPrice(current, operation));
  }
  return plan;
}

/**
 * The regions the preview didn't show as they are now: changed since
 * (PRICE_CHANGED) or not in it (NOT_PREVIEWED). Any of them holds the whole
 * item back for review; none is ever skipped.
 */
function unreviewedRegions(plan: RegionPlan, expected: Record<string, string> | undefined): ReviewRegion[] {
  const out: ReviewRegion[] = [];
  for (const { regionCode, oldPrice, newPrice } of plan.changes) {
    const previewed = expected?.[regionCode];
    if (previewed === undefined) out.push({ regionCode, code: 'NOT_PREVIEWED', oldPrice, newPrice });
    else if (previewed !== oldPrice) out.push({ regionCode, code: 'PRICE_CHANGED', previewed, oldPrice, newPrice });
  }
  return out;
}

type BulkResult = {
  id: string;
  basePlanId?: string;
  success: boolean;
  committed: boolean;
  error?: string;
  /** PRICE_CHANGED with `needsReview` */
  code?: typeof PRICE_CHANGED;
  /** Held back, nothing written: its prices changed since the preview; preview it again and confirm */
  needsReview?: boolean;
  /** With `needsReview`: the regions that differ from the preview (none of them when the write helper's own read refused) */
  reviewRegions?: ReviewRegion[];
  changes?: Array<{ regionCode: string; oldPrice: string; newPrice: string }>;
  /** Target regions left unchanged, with the reason */
  skippedRegions?: SkippedRegion[];
  /** Regions written (or previewed) with a warning about their new price */
  warnings?: RegionWarning[];
  /** Regions (targeted or not) whose stored price is in a currency Play no longer bills them in */
  currencyChanges?: CurrencyChange[];
};

/**
 * Regions Play moved to a new billing currency, and whether this update prices
 * each in it. Any left in the old currency make Play refuse the whole write.
 */
function currencyChangesOf(prices: Record<string, Money | undefined>, plan: RegionPlan, live: LiveRegions | undefined): CurrencyChange[] {
  const priced = new Set(plan.changes.map((c) => c.regionCode));
  return Object.entries(prices)
    .flatMap(([regionCode, current]) => {
      const billedIn = changedCurrency(regionCode, current, live);
      return billedIn && current ? [{ regionCode, billedIn, storedPrice: formatMoney(current), priced: priced.has(regionCode) }] : [];
    })
    .sort((a, b) => a.regionCode.localeCompare(b.regionCode));
}

/** The refusal for an item that would send a region back in a currency Play no longer bills it in */
function currencyChangedError(changes: CurrencyChange[]): string {
  const left = changes.filter((c) => !c.priced);
  const regions = left.map((c) => c.regionCode).join(', ');
  return `${REGION_CURRENCY_CHANGED}: Google Play changed the billing currency of ${regions} (${left
    .map((c) => `${c.regionCode}: billing now in ${c.billedIn} (was ${c.storedPrice})`)
    .join('; ')}). Google Play refuses any price edit here until ${left.length === 1 ? 'it has' : 'each has'} a price in the new currency: set it on the product or base plan page, or with a fixed price in that currency here. Nothing was written.`;
}

/** An item or base plan left out because the request already covers it */
type DroppedDuplicate = {
  type: 'product' | 'subscription';
  id: string;
  basePlanId?: string;
  /** REPEATED_ITEM: the same item twice; BASE_PLAN_COVERED: a base plan an earlier item already handled */
  reason: 'REPEATED_ITEM' | 'BASE_PLAN_COVERED';
};

export async function POST(request: NextRequest) {
  const crossSite = rejectCrossSite(request);
  if (crossSite) return crossSite;
  try {
    const auth = requireGoogleAuth(request);
    if (!auth.ok) return auth.response;
    const { tokens } = auth;

    const read = await readJsonBody(request, LARGE_BODY_LIMIT);
    if (!read.ok) return read.response;
    const result = bulkUpdateSchema.safeParse(read.body);

    if (!result.success) {
      return NextResponse.json(
        { error: 'Invalid request body', details: result.error.issues },
        { status: 400 }
      );
    }

    const { items, operation, targetRegions, stopOnFailure, dryRun, expectedPrices, exchangeRatesUsed } = result.data;
    if (!dryRun && !expectedPrices) {
      return NextResponse.json(
        { error: 'Preview first: send dryRun: true, then the same request with expectedPrices from the preview' },
        { status: 400 }
      );
    }
    // One request budget for the whole bulk run
    const ctx = { budget: new RequestBudget() };

    // Play's billing currency per region now, read once for every item. If
    // the read fails the preview can't flag currency changes; the write
    // helpers read it again and refuse a region in the old currency.
    let live: LiveRegions | undefined;
    try {
      live = await fetchLiveRegions(tokens, auth.packageName, ctx);
    } catch (error) {
      // Refused before any item was read: nothing to report per item
      const refusedToken = googleRefusedTokenResponse(error);
      if (refusedToken) return refusedToken;
      console.error('Bulk update: could not read Google Play region currencies:', toApiError(error, 'google').message);
    }
    const liveOption = live?.version ? { liveRegions: live } : {};

    // The day's exchange rates, read once, for a fixed price in regions billed
    // in another currency or a region Play moved to a new currency; then
    // Play's own conversion (read above), then the fallback table
    const conversion: Conversion = {
      rounding: operation.rounding ?? 'nearest-99',
      options: live?.usdRates ? { store: { store: 'google-play', regions: live.usdRates } } : {},
    };
    let ratesRead: Promise<void> | undefined;
    const readRates = () =>
      (ratesRead ??= (async () => {
        try {
          conversion.rates = await getExchangeRates();
        } catch (error) {
          // Play's conversion and the fallback rates still convert; only a currency nobody has a rate for is refused
          console.error('Bulk update: no exchange rates:', error instanceof Error ? error.name : 'unknown error');
        }
      })());
    if (operation.type === 'fixed') await readRates();
    /** Every conversion this request made, reported as exchangeRates.used */
    const ratesUsed: Record<string, string> = {};
    let liveRatesUsed = false;

    const results: BulkResult[] = [];
    let stopped = false;
    // Google refused the token: stop, and answer 401 with the results so far
    let refused = false;
    const skippedError = () => (refused ? SKIPPED_AFTER_REFUSAL : SKIPPED_AFTER_FAILURE);
    /** A failed item or base plan; a refused token stops the run whatever stopOnFailure says */
    const failed = (head: { id: string; basePlanId?: string }, error: unknown) => {
      if (isGoogleRefusedToken(error)) {
        refused = true;
        stopped = true;
        results.push({ ...head, success: false, committed: false, error: GOOGLE_REFUSED_TOKEN_MESSAGE });
        return;
      }
      const apiError = toApiError(error, 'google');
      if (apiError.code === PRICE_CHANGED) {
        // The write helper's own fresh read found a price changed since this
        // request's: nothing was sent; the item goes back to the review
        results.push({ ...head, success: false, committed: false, needsReview: true, code: PRICE_CHANGED, error: apiError.message });
        return;
      }
      results.push({ ...head, success: false, committed: false, error: apiError.message });
      if (stopOnFailure) stopped = true;
    };
    // Each product / base plan at most once per request (first occurrence wins)
    const seen = new Set<string>();
    const firstTime = (key: string) => (seen.has(key) ? false : (seen.add(key), true));
    const duplicates: DroppedDuplicate[] = [];

    /** Plans one product or base plan, writes it unless this is a dry run, and records the result */
    const run = async (
      key: string,
      head: { id: string; basePlanId?: string },
      prices: Record<string, Money | undefined>,
      write: (plan: RegionPlan) => Promise<unknown>
    ) => {
      // A percentage or rounding reads the rates only when a target region Play moved needs converting
      if (targetRegions.some((regionCode) => changedCurrency(regionCode, prices[regionCode], live))) await readRates();
      const plan = planRegions(prices, targetRegions, operation, live, conversion);
      const changes = plan.changes.map(({ regionCode, oldPrice, newPrice }) => ({ regionCode, oldPrice, newPrice }));
      const skipped = {
        ...(plan.skippedRegions.length > 0 ? { skippedRegions: plan.skippedRegions } : {}),
        ...(plan.warnings.length > 0 ? { warnings: plan.warnings } : {}),
      };
      if (!firstTime(key)) {
        // already handled in this request (a subscription item and one of its base plans)
        duplicates.push({ type: head.basePlanId ? 'subscription' : 'product', ...head, reason: 'BASE_PLAN_COVERED' });
        return;
      }
      if (plan.unconvertible.length > 0) {
        // Never a skipped region and never a 1.0 rate: say which regions have no rate, send nothing
        results.push({ ...head, success: false, committed: false, error: missingRateError(plan.unconvertible, conversion.options), changes, ...skipped });
        if (stopOnFailure) stopped = true;
        return;
      }
      const conversions = plan.changes.flatMap((c) => (c.converted ? [c.converted] : []));
      for (const used of conversions) {
        ratesUsed[used.key] = used.value;
        if (used.live) liveRatesUsed = true;
      }
      const currencyChanges = currencyChangesOf(prices, plan, live);
      const flagged = currencyChanges.length > 0 ? { currencyChanges } : {};
      if (currencyChanges.some((c) => !c.priced)) {
        // Play refuses a write that sends a region back in its old currency: say so now, send nothing
        results.push({ ...head, success: false, committed: false, error: currencyChangedError(currencyChanges), changes, ...skipped, ...flagged });
        if (stopOnFailure) stopped = true;
        return;
      }
      // Never write a price the user didn't see (after the refusals a new
      // preview can't fix, before RATES_CHANGED: the new preview brings new rates),
      // nor drop a region for it: hold the item back with its fresh preview, for the review again
      const unreviewed = dryRun ? [] : unreviewedRegions(plan, expectedPrices?.[key]);
      if (unreviewed.length > 0) {
        results.push({ ...head, success: false, committed: false, needsReview: true, code: PRICE_CHANGED, error: heldForReview(unreviewed), reviewRegions: unreviewed, changes, ...skipped, ...flagged });
        return;
      }
      if (conversions.length > 0) {
        if (!dryRun && conversions.some((used) => exchangeRatesUsed?.[used.key] !== used.value)) {
          results.push({ ...head, success: false, committed: false, error: RATES_CHANGED, changes, ...skipped });
          if (stopOnFailure) stopped = true;
          return;
        }
      }
      // Nothing to write is a failure, not a successful no-op
      if (plan.changes.length === 0) {
        results.push({ ...head, success: false, committed: false, error: 'None of the target regions can be changed', ...skipped });
        if (stopOnFailure) stopped = true;
        return;
      }
      if (!dryRun) await write(plan);
      results.push({ ...head, success: true, committed: !dryRun, changes, ...skipped, ...flagged });
    };

    const uniqueItems = items.filter((item) => {
      if (firstTime(`${item.type}:${item.id}/${item.basePlanId ?? '*'}`)) return true;
      duplicates.push({ type: item.type, id: item.id, ...(item.basePlanId ? { basePlanId: item.basePlanId } : {}), reason: 'REPEATED_ITEM' });
      return false;
    });
    seen.clear();
    for (const item of uniqueItems) {
      if (stopped) {
        results.push({ id: item.id, basePlanId: item.basePlanId, success: false, committed: false, error: skippedError() });
        continue;
      }

      try {
        if (item.type === 'product') {
          const product = await getInAppProduct(tokens, auth.packageName, item.id, ctx);
          if (!product) {
            results.push({ id: item.id, success: false, committed: false, error: 'Product not found' });
            if (stopOnFailure) stopped = true;
            continue;
          }
          await run(item.id, { id: item.id }, product.prices ?? {}, (plan) =>
            updateInAppProductPrices(
              tokens,
              auth.packageName,
              item.id,
              Object.fromEntries(plan.changes.map((c) => [c.regionCode, c.price])),
              undefined,
              ctx,
              { expected: Object.fromEntries(plan.changes.map((c) => [c.regionCode, c.current])), ...liveOption }
            )
          );
        } else {
          const subscription = await getSubscription(tokens, auth.packageName, item.id, ctx);
          if (!subscription) {
            results.push({ id: item.id, basePlanId: item.basePlanId, success: false, committed: false, error: 'Subscription not found' });
            if (stopOnFailure) stopped = true;
            continue;
          }

          // Without a basePlanId the item expands to every base plan of the
          // subscription, each reported as its own result
          const basePlans = item.basePlanId
            ? (subscription.basePlans ?? []).filter((bp) => bp.basePlanId === item.basePlanId)
            : subscription.basePlans ?? [];

          if (basePlans.length === 0) {
            results.push({
              id: item.id,
              basePlanId: item.basePlanId,
              success: false,
              committed: false,
              error: item.basePlanId ? 'Base plan not found' : 'Subscription has no base plans',
            });
            if (stopOnFailure) stopped = true;
            continue;
          }

          for (const basePlan of basePlans) {
            const head = { id: item.id, basePlanId: basePlan.basePlanId };
            if (stopped) {
              results.push({ ...head, success: false, committed: false, error: skippedError() });
              continue;
            }
            try {
              const configs = new Map((basePlan.regionalConfigs ?? []).map((rc) => [rc.regionCode, rc]));
              const prices = Object.fromEntries([...configs].map(([region, rc]) => [region, rc.price]));
              await run(`${item.id}/${basePlan.basePlanId}`, head, prices, (plan) => {
                // Same price maths as products; everything else in the config is sent back as fetched
                const newConfigs: RegionalBasePlanConfig[] = plan.changes.map((c) => ({ ...configs.get(c.regionCode)!, price: c.price }));
                return updateBasePlanPrices(tokens, auth.packageName, item.id, basePlan.basePlanId, newConfigs, ctx, {
                  expected: Object.fromEntries(plan.changes.map((c) => [c.regionCode, c.current])),
                  ...liveOption,
                });
              });
            } catch (error) {
              // One failing base plan must not hide the outcome of the others
              failed(head, error);
            }
          }
        }
      } catch (error) {
        failed({ id: item.id, basePlanId: item.basePlanId }, error);
      }
    }

    const successful = results.filter((r) => r.success).length;
    const failedCount = results.filter((r) => !r.success).length;
    const committed = results.filter((r) => r.committed).length;
    const skipped = results.filter((r) => !r.success && r.error?.startsWith('Skipped')).length;
    const skippedRegions = results.reduce((n, r) => n + (r.skippedRegions?.length ?? 0), 0);
    const needsReview = results.filter((r) => r.needsReview).length;

    const summary = {
      success: failedCount === 0 && successful > 0,
      ...(dryRun ? { dryRun: true } : {}),
      // One result per product / base plan (subscriptions expand to base plans)
      total: results.length,
      successful,
      failed: failedCount,
      committed,
      skippedRegions,
      // Results held back, nothing written, because their prices changed since the preview: preview them again
      ...(needsReview > 0 ? { needsReview } : {}),
      ...(stopped ? { stoppedEarly: true, skipped } : {}),
      // Items and base plans dropped because the request already covers them
      ...(duplicates.length > 0 ? { duplicates } : {}),
      // The rates prices were converted with; a write sends `used` back as exchangeRatesUsed
      ...(Object.keys(ratesUsed).length > 0
        ? {
            exchangeRates: {
              ...(liveRatesUsed && conversion.rates ? { timestamp: conversion.rates.timestamp, date: ratesDate(conversion.rates) } : {}),
              used: ratesUsed,
            },
          }
        : {}),
      results,
    };
    if (refused) return storeRefusedTokenResponse(GOOGLE_REFUSED_TOKEN_MESSAGE, summary);
    return NextResponse.json(summary);
  } catch (error) {
    const refusedToken = googleRefusedTokenResponse(error);
    if (refusedToken) return refusedToken;
    console.error('Bulk update error:', error);
    return NextResponse.json(
      { error: 'Failed to perform bulk update' },
      { status: 500 }
    );
  }
}
