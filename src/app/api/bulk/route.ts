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
  currencyScale,
  decimalToMoney,
  describeConversion,
  fitPlayPriceRange,
  moneyToDecimal,
  roundDecimal,
  type ConversionRates,
  type Decimal,
  type PlayPriceRangeWarning,
} from '@/lib/pricing';
import { conversionRates } from '@/lib/exchange-rates/conversion';
import { currencyCodeSchema, googlePlayBasePlanIdSchema, googlePlaySkuSchema, regionCodeSchema } from '@/lib/validation';

// POST /api/bulk: one operation (percentage, fixed price, round) on the
// existing prices of several Google Play products or base plans.
//
// Two steps, so nothing is written that wasn't shown:
// 1. { ..., dryRun: true } reads the products and returns, per product or
//    base plan, every region's current price (`oldPrice`) and the price the
//    operation gives (`newPrice`). Nothing is written.
// 2. The same request with `expectedPrices` ({ "<id>" or "<id>/<basePlanId>":
//    { "<region>": "<oldPrice from the preview>" } }) writes only the regions
//    listed there whose price is still exactly what the preview showed;
//    a region whose price has changed since, or that the preview didn't list,
//    is left alone and reported (PRICE_CHANGED / NOT_PREVIEWED).
//
// "fixed" sets one amount in one currency (`currency`); regions billed in
// another currency are left alone (OTHER_CURRENCY), except a region Play
// moved to a new billing currency (below).
//
// The previewed prices are checked twice: against this request's read, and
// again by the write helper against its own fresh read just before the PATCH
// (`expected`), so a price changed in between refuses the write
// (PRICE_CHANGED). Items are deduplicated on product / base plan, so no base
// plan is written twice in one request; what was dropped is listed in
// `duplicates`.
//
// Play's live billing currency per region is read once per request (one
// read-only price conversion). A region whose stored price is in a currency
// Play no longer bills it in (AR: ARS -> USD) is flagged in the preview
// (`currencyChanges`) and, when targeted, converted instead of skipped (board
// decision 2026-12-14: never skip a region): the stored old-currency price
// (or a fixed price given in the old currency) is converted into the new
// currency at the day's rate (lib/exchange-rates/conversion.ts: the daily
// snapshot or the operator key's cached rates, else the built-in fallback
// rates), then the percentage or rounding is applied, and the region carries a
// CURRENCY_CONVERTED warning naming both currencies, the rate and its source.
// Rates are read only when a target region needs it, once per request. Only a
// region with no rate for its currencies is left out (CURRENCY_CHANGED). An
// item that keeps such a region in the old currency (not targeted, or no rate)
// is refused up front (REGION_CURRENCY_CHANGED), since Play refuses every
// write that sends it back.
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
  code?: 'NO_PRICE' | 'OTHER_CURRENCY' | 'PRICE_CHANGED' | 'NOT_PREVIEWED' | 'CURRENCY_CHANGED';
};

/**
 * A region that is written, with something to know about its new price: its
 * range (PRI-184), or CURRENCY_CONVERTED (Play moved it to a new billing
 * currency; the price was converted at the rate the message names)
 */
type RegionWarning = PlayPriceRangeWarning | { regionCode: string; code: 'CURRENCY_CONVERTED'; message: string };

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
const PRICE_CHANGED = 'The price changed since the preview; preview again';
const NOT_PREVIEWED = 'Not in the preview this update was confirmed against';
const SKIPPED_AFTER_FAILURE = 'Skipped due to earlier failure (stopOnFailure)';
const SKIPPED_AFTER_REFUSAL = 'Skipped: Google Play refused the access token';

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
  })
  .superRefine((op, ctx) => {
    if (op.type === 'fixed') {
      if (op.value === undefined || op.value < 0) ctx.addIssue({ code: 'custom', path: ['value'], message: 'A fixed price must be 0 or more' });
      else if (op.value > MAX_FIXED_PRICE) ctx.addIssue({ code: 'custom', path: ['value'], message: `A fixed price cannot exceed ${MAX_FIXED_PRICE}` });
      if (!op.currency) ctx.addIssue({ code: 'custom', path: ['currency'], message: 'A fixed price needs its currency; only regions billed in it are changed' });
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
});

type BulkOperation = z.infer<typeof bulkOperationSchema>;

/** A Money as "<currency> <exact decimal>", e.g. "USD 9.99"; never through floating point */
function formatMoney(money: Money): string {
  const nanos = money.nanos ? String(money.nanos).padStart(9, '0').replace(/0+$/, '') : '';
  return `${money.currencyCode} ${money.units}${nanos ? `.${nanos}` : ''}`;
}

interface RegionPlan {
  changes: Array<{ regionCode: string; oldPrice: string; newPrice: string; price: Money; current: Money }>;
  skippedRegions: SkippedRegion[];
  warnings: RegionWarning[];
}

/** The billing currency Play has moved the region to, if its stored price is in another one */
function changedCurrency(regionCode: string, current: Money | undefined, live: LiveRegions | undefined): string | undefined {
  const billedIn = live?.currencies[regionCode];
  return current?.currencyCode && billedIn && billedIn !== current.currencyCode ? billedIn : undefined;
}

/** "AR: billing now in USD (was ARS 9999)" */
const billingNowIn = (regionCode: string, billedIn: string, current: Money) =>
  `${regionCode}: billing now in ${billedIn} (was ${formatMoney(current)})`;

/** Money for an exact Decimal amount (at most 9 fraction digits) */
function moneyOf(currencyCode: string, amount: Decimal): Money {
  const { units, nanos } = decimalToMoney(roundDecimal(amount, 9, 'half-up'));
  return { currencyCode, units, ...(nanos ? { nanos } : {}) };
}

/** A "fixed" operation's amount as an exact Decimal (validated by the schema) */
function fixedAmount(operation: BulkOperation): Decimal | undefined {
  if (operation.value === undefined || !operation.currency) return undefined;
  const fixed = amountInCurrency(operation.value, operation.currency);
  return 'error' in fixed ? undefined : fixed.amount;
}

/** Whether any target region's stored price is in a currency Play no longer bills it in */
function needsConversion(prices: Record<string, Money | undefined>, targetRegions: string[], live: LiveRegions | undefined): boolean {
  return targetRegions.some((regionCode) => changedCurrency(regionCode, prices[regionCode], live) !== undefined);
}

/** What the operation does to each target region of one product or base plan */
function planRegions(
  prices: Record<string, Money | undefined>,
  targetRegions: string[],
  operation: BulkOperation,
  live: LiveRegions | undefined,
  rates: ConversionRates[]
): RegionPlan {
  const plan: RegionPlan = { changes: [], skippedRegions: [], warnings: [] };
  /** Plans the new price, raised to Google's published minimum for the region when below it */
  const change = (regionCode: string, current: Money, computed: Money) => {
    const { price, warning } = fitPlayPriceRange(regionCode, computed);
    if (warning) plan.warnings.push(warning);
    plan.changes.push({ regionCode, oldPrice: formatMoney(current), newPrice: formatMoney(price), price, current });
  };
  for (const regionCode of targetRegions) {
    const current = prices[regionCode];
    if (!current) {
      plan.skippedRegions.push({ regionCode, reason: NO_EXISTING_PRICE, code: 'NO_PRICE' });
      continue;
    }
    const billedIn = changedCurrency(regionCode, current, live);
    if (billedIn) {
      if (operation.type === 'fixed' && operation.currency === billedIn) {
        // A fixed price in the currency Play bills the region in now replaces the old currency's price
        change(regionCode, current, calculateNewPrice({ ...current, currencyCode: billedIn }, operation));
        continue;
      }
      if (operation.type === 'fixed' && operation.currency !== current.currencyCode) {
        // A fixed price in a third currency prices no region billed otherwise (as below)
        plan.skippedRegions.push({ regionCode, reason: `${billingNowIn(regionCode, billedIn, current)}: a fixed price in ${operation.currency} doesn't price it. Set its price in ${billedIn}.`, code: 'OTHER_CURRENCY' });
        continue;
      }
      // Convert into the new currency (the stored price, or a fixed price given in the old currency), then apply the operation
      const fixed = operation.type === 'fixed';
      const from = current.currencyCode;
      const amount = fixed ? fixedAmount(operation) : moneyToDecimal(current.units, current.nanos);
      const conversion = amount === undefined ? undefined : convertAmount(amount, from, billedIn, rates);
      if (!conversion) {
        plan.skippedRegions.push({
          regionCode,
          reason: `${billingNowIn(regionCode, billedIn, current)}: no exchange rate from ${from} to ${billedIn} was found to convert ${
            fixed ? 'the fixed price' : 'the old price'
          }. Set its price in ${billedIn}.`,
          code: 'CURRENCY_CHANGED',
        });
        continue;
      }
      const computed = fixed
        ? moneyOf(billedIn, roundDecimal(conversion.converted, currencyScale(billedIn), 'half-up'))
        : calculateNewPrice(moneyOf(billedIn, conversion.converted), operation);
      plan.warnings.push({
        regionCode,
        code: 'CURRENCY_CONVERTED',
        message: `${billingNowIn(regionCode, billedIn, current)}; ${describeConversion(conversion)}${
          fixed ? ', rounded to the currency' : `, then applied the ${operation.type === 'round' ? 'rounding' : 'percentage'}`
        }`,
      });
      change(regionCode, current, computed);
      continue;
    }
    if (operation.type === 'fixed' && current.currencyCode !== operation.currency) {
      plan.skippedRegions.push({
        regionCode,
        reason: `Billed in ${current.currencyCode}, not ${operation.currency}: a fixed price is never converted`,
        code: 'OTHER_CURRENCY',
      });
      continue;
    }
    change(regionCode, current, calculateNewPrice(current, operation));
  }
  return plan;
}

/** Keeps only regions whose current price is still what the preview showed */
function confirmedAgainst(plan: RegionPlan, expected: Record<string, string> | undefined): RegionPlan {
  const out: RegionPlan = { changes: [], skippedRegions: [...plan.skippedRegions], warnings: [] };
  for (const change of plan.changes) {
    const previewed = expected?.[change.regionCode];
    if (previewed === undefined) out.skippedRegions.push({ regionCode: change.regionCode, reason: NOT_PREVIEWED, code: 'NOT_PREVIEWED' });
    else if (previewed !== change.oldPrice) out.skippedRegions.push({ regionCode: change.regionCode, reason: PRICE_CHANGED, code: 'PRICE_CHANGED' });
    else out.changes.push(change);
  }
  const written = new Set(out.changes.map((c) => c.regionCode));
  out.warnings = plan.warnings.filter((w) => written.has(w.regionCode));
  return out;
}

type BulkResult = {
  id: string;
  basePlanId?: string;
  success: boolean;
  committed: boolean;
  error?: string;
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

    const { items, operation, targetRegions, stopOnFailure, dryRun, expectedPrices } = result.data;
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
      results.push({ ...head, success: false, committed: false, error: toApiError(error, 'google').message });
      if (stopOnFailure) stopped = true;
    };
    // Each product / base plan at most once per request (first occurrence wins)
    const seen = new Set<string>();
    const firstTime = (key: string) => (seen.has(key) ? false : (seen.add(key), true));
    const duplicates: DroppedDuplicate[] = [];
    let ratesRead: Promise<ConversionRates[]> | undefined;

    /** Plans one product or base plan, writes it unless this is a dry run, and records the result */
    const run = async (
      key: string,
      head: { id: string; basePlanId?: string },
      prices: Record<string, Money | undefined>,
      write: (plan: RegionPlan) => Promise<unknown>
    ) => {
      // Exchange rates are read only when a target region needs converting, at most once per request
      const rates = needsConversion(prices, targetRegions, live) ? await (ratesRead ??= conversionRates()) : [];
      const planned = planRegions(prices, targetRegions, operation, live, rates);
      const plan = dryRun ? planned : confirmedAgainst(planned, expectedPrices?.[key]);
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
      const currencyChanges = currencyChangesOf(prices, plan, live);
      const flagged = currencyChanges.length > 0 ? { currencyChanges } : {};
      if (currencyChanges.some((c) => !c.priced)) {
        // Play refuses a write that sends a region back in its old currency: say so now, send nothing
        results.push({ ...head, success: false, committed: false, error: currencyChangedError(currencyChanges), changes, ...skipped, ...flagged });
        if (stopOnFailure) stopped = true;
        return;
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

    const summary = {
      success: failedCount === 0 && successful > 0,
      ...(dryRun ? { dryRun: true } : {}),
      // One result per product / base plan (subscriptions expand to base plans)
      total: results.length,
      successful,
      failed: failedCount,
      committed,
      skippedRegions,
      ...(stopped ? { stoppedEarly: true, skipped } : {}),
      // Items and base plans dropped because the request already covers them
      ...(duplicates.length > 0 ? { duplicates } : {}),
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
