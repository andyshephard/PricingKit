// Pricing spec: the desired base prices, as a file (pricing as code).
//
// A spec names products and the base price each territory should have.
// `plan` reads the current state, turns the spec into per-territory targets
// (specTargets), snaps them to store prices through an adapter and diffs
// them into a ChangeSet. The spec never names price point IDs: those are
// resolved live when planning.
//
// Format v1 is JSON:
// {
//   "kind": "pricingkit.spec", "schemaVersion": 1,
//   "app": { "bundleId": "com.example.app" },
//   "products": [{
//     "product": { "platform": "apple", "type": "subscription", "id": "1234567890" },
//     "targets": { "type": "fixed", "prices": { "GB": "4.99", "US": { "amount": "5.99", "currency": "USD" } } },
//     "snap": "nearest"
//   }]
// }
//
// Targets: "fixed" (prices per territory), "percentOfCurrent" (each
// territory's current price times a percentage) or "strategy" (one base
// price spread to every territory by a price-parity strategy from
// strategies.ts: PPP, Big Mac or Netflix index, or plain currency
// conversion), e.g.
//   { "type": "strategy", "strategy": "ppp", "base": { "territory": "US", "amount": "9.99" },
//     "rounding": "nearest-99" }
// Strategy targets use the built-in indexes and, unless the spec gives
// "exchangeRates" (units of each currency per US dollar), the built-in
// fallback exchange rates, so a plan is reproducible offline.
//
// The "custom" strategy takes a per-territory multiplier table instead of an
// index: { "strategy": "custom", "base": {...}, "multipliers": { "IN": "0.4",
// "GB": "0.9" } }. A territory's price is the base price converted to its
// currency times multipliers[territory] / multipliers[base territory] (the
// base territory's multiplier defaults to 1). Without "territories" it prices
// the territories in the table. A territory "territories" names that the
// table leaves out is filled with its PPP multiplier relative to the base
// (static index, as the ppp strategy) and listed in a plan warning; never a
// silent 1.0, never skipped. The CLI also reads the table from a CSV file
// ("multipliersFile", see src/cli/spec-file.ts).
//
// Phase 8 options:
// - "measure": "proceeds" makes a product's fixed or strategy targets mean
//   what the developer receives (net of tax and the store's commission)
//   rather than the customer price. Apple snaps to the price point with the
//   nearest proceeds; Google Play prices proceeds / (1 - commission) as the
//   tax-exclusive price ("commission", default "0.15").
// - "consent": the existing-subscriber rules (price-increase.ts) need the
//   billing period and the last increase; "maxIncreaseWithoutConsent": true
//   refuses a plan in which any territory would need subscribers' consent.
// - "pppStaleness" (ppp strategy): cap (default; PPP data older than
//   maxAgeYears is used as it is, with a warning on the territory and the
//   PPP freshness entry marked stale) or inflate (carry it forward with the
//   "cpi" table: ratios, or CPI levels by year compared over each territory's
//   own data years (ppp-cpi.ts, PRI-270); a territory without CPI is treated
//   as under cap).
//   Also allowed on custom, for the territories it fills from PPP. Never a
//   skip (board decision PRI-211); "freshness.refuseStale" refuses the plan.
// - "freshness": maximum ages of the reference data (freshness.ts); stale
//   data is a warning, or refuses the plan with "refuseStale".
//
// Phase 6: "baseTerritory" is per product. It is the territory a product's
// prices are anchored on (products of one app may use different ones), and a
// strategy target that leaves out base.territory takes it. There is no
// app-wide base territory anywhere in a spec. Fixed targets may also come
// from a prices CSV ("pricesFile", read by the CLI, see prices-csv.ts).

import { z } from 'zod';
import { MAX_STRATEGY_TARGET, SPEC_ROUNDINGS, SPEC_STRATEGIES, STRATEGY_BASE_MESSAGE, STRATEGY_EXCHANGE_RATE_MESSAGE, strategyBaseInRange, strategyExchangeRateInRange, type SpecRounding, type SpecStrategy } from './strategy-options';
import { appRefSchema, productRefSchema, type PlanSkip } from './changeset';
import { compareDecimal, decimalFromNumber, decimalToNumber, divideDecimal, isDecimalString, moneyToDecimal, multiplyDecimal, normalizeDecimal, roundDecimal, type Decimal } from './decimal';
import { isCpiLevelsTable, pppCpiTableSchema, type PppCpiTable } from './ppp-cpi';
import { localTaxFactors, localTaxForBase, type LocalTaxSource } from './local-tax';
import { isCalendarDate, type AppRef, type ProductPriceState, type ProductRef } from './model';
import type { ResolveTarget } from './adapter';
import { currencyScale } from './rounding';
import type { SnapMode } from './snap';
import {
  calculateRegionalPrice,
  exchangeRateFor,
  exchangeRateSourceLabel,
  exchangeRateSourcesLabel,
  pppFillMultiplier,
  type DynamicExchangeRates,
  type DynamicPPPData,
  type ExchangeRateOptions,
  type StoreExchangeRates,
} from './strategies';
import { FALLBACK_EXCHANGE_RATES } from './indexes/exchange-rates';
import { fillMissingMultipliers } from './multipliers';
import type { TargetMeasure } from './adapter';
import { cpiRatioSince, DEFAULT_PPP_MAX_AGE_YEARS, latestCpiYear, pppStalenessAdjustment, REFERENCE_DATA, REFERENCE_DATA_IDS, type PppStalenessResult, type ReferenceDataId } from './freshness';
import { getPricingIndexEntry } from './indexes/ppp';
import { HOUSEHOLD_PPP_INDEX } from './indexes/ppp-household';
import { isLongerThanAYear } from './price-increase';
import {
  convertAmount,
  describeConversion,
  describeCurrencyChange,
  territoryCurrencyChange,
  type CurrencyChange,
  type CurrencyConversion,
} from './currency-change';

export const PRICING_SPEC_KIND = 'pricingkit.spec' as const;
export const PRICING_SPEC_SCHEMA_VERSION = 1 as const;

/** A price in the territory's own currency. A bare amount takes the currency the territory is priced in now. */
export type SpecPrice = Decimal | { amount: Decimal; currency: string };

/**
 * Rates for a territory the store moved to a new billing currency (fixed and
 * percentOfCurrent targets): units of each currency per US dollar, over the
 * built-in fallback rates for the currencies given.
 */
export interface SpecConversionRates {
  exchangeRates?: Record<string, Decimal>;
  /** The date of `exchangeRates` (YYYY-MM-DD) */
  exchangeRatesAsOf?: string;
}

export type SpecTargets =
  /** These territories get exactly these prices (before snapping) */
  | ({ type: 'fixed'; prices: Record<string, SpecPrice> } & SpecConversionRates)
  /** Each territory's current price times percent/100 ("110" = a 10% rise) */
  | ({ type: 'percentOfCurrent'; percent: Decimal; territories?: 'all' | string[] } & SpecConversionRates)
  /** One base price spread to each territory by a pricing strategy (strategies.ts) */
  | StrategyTargets;

export { SPEC_STRATEGIES, SPEC_ROUNDINGS, type SpecStrategy, type SpecRounding } from './strategy-options';

export interface StrategyTargets {
  type: 'strategy';
  strategy: SpecStrategy;
  /**
   * The price in one territory every other price is derived from. Currency
   * defaults to the territory's current one. The territory defaults to the
   * product's own baseTerritory (filled in when the spec is parsed).
   */
  base: { territory: string; amount: Decimal; currency?: string };
  /** Default: "none" on the App Store (snapping picks the price point), "nearest-99" on Google Play */
  rounding?: SpecRounding;
  /** Territories to price (default: every territory the product is priced in now) */
  territories?: 'all' | string[];
  /** Units of each currency per US dollar; overrides the built-in fallback rates for those currencies */
  exchangeRates?: Record<string, Decimal>;
  /** The date of `exchangeRates` (YYYY-MM-DD), for the freshness check */
  exchangeRatesAsOf?: string;
  /** custom strategy: multiplier per territory, relative to the base territory (whose own defaults to 1) */
  multipliers?: Record<string, Decimal>;
  /** ppp strategy (and custom's PPP fills): what to do with PPP data older than maxAgeYears */
  pppStaleness?: {
    mode?: 'cap' | 'inflate';
    maxAgeYears?: number;
    /**
     * inflate, per territory (the base territory included): CPI now / CPI in the PPP data year,
     * or CPI levels by year ({ "2021": "100", "2026": "310" }), one form per table (ppp-cpi.ts)
     */
    cpi?: PppCpiTable;
  };  /**
   * Include local tax so proceeds match (PRI-265): each territory's price is
   * multiplied by its tax factor over the base territory's, read from the
   * store's own figures (App Store customer price over proceeds, Google Play's
   * tax per region). The base amount stays a customer price. A territory (or
   * base) with no figure is priced without it, with a warning. Not with the
   * product's measure "proceeds" (LOCAL_TAX_WITH_PROCEEDS).
   */
  includeLocalTax?: boolean;
}

export interface SpecConsent {
  /** Refuse the plan if any territory's change would need existing subscribers' consent */
  maxIncreaseWithoutConsent?: boolean;
  /** The subscription's billing period (ISO 8601: P1W, P1M, P3M, P6M, P1Y) */
  billingPeriod?: string;
  /** When existing subscribers last saw a price increase (YYYY-MM-DD), for every territory or per territory */
  lastIncreaseAt?: string | Record<string, string>;
}

export interface PricingSpecProduct {
  product: ProductRef;
  /**
   * This product's base territory (alpha-2): the territory its prices are
   * anchored on. Per product, never app-wide. A strategy target without
   * base.territory uses it; when both are given they must agree.
   */
  baseTerritory?: string;
  targets: SpecTargets;
  /** Apple: how a target snaps to the territory's price points (default nearest). Play has no ladder; ignored there. */
  snap?: SnapMode;
  /** Apple: schedule the prices for this date (YYYY-MM-DD) instead of changing them now */
  startDate?: string;
  /** Allow prices for territories that have none yet (default false) */
  allowNewTerritories?: boolean;
  /** Apple: keep existing subscribers on their current price (default true) */
  preserveCurrentPrice?: boolean;
  /** What the target amounts mean: the customer price (default) or the developer's proceeds */
  measure?: TargetMeasure;
  /** Google Play: service fee assumed for proceeds, a fraction (default "0.15") */
  commission?: Decimal;
  /** Existing-subscriber rules: inputs and the no-consent guard */
  consent?: SpecConsent;
}

export interface SpecFreshness {
  /** Maximum age in days per reference data set (defaults: freshness.ts DEFAULT_MAX_AGE_DAYS) */
  maxAgeDays?: Partial<Record<ReferenceDataId, number>>;
  /** Refuse the plan when data it used is older than its maximum age (default: warn) */
  refuseStale?: boolean;
}

export interface PricingSpec {
  kind: typeof PRICING_SPEC_KIND;
  schemaVersion: typeof PRICING_SPEC_SCHEMA_VERSION;
  app: AppRef;
  description?: string;
  products: PricingSpecProduct[];
  freshness?: SpecFreshness;
}

const decimalSchema = z
  .string()
  .refine((v) => isDecimalString(v), { message: 'must be a plain decimal string such as "4.99"' })
  .transform((v) => normalizeDecimal(v));
const nonNegativeDecimal = decimalSchema.refine((v) => !v.startsWith('-'), { message: 'must not be negative' });
const territorySchema = z.string().regex(/^[A-Z]{2}$/, 'territory must be ISO 3166-1 alpha-2, e.g. "GB"');
const dateSchema = z.string().refine((v) => isCalendarDate(v), { message: 'must be a real date, YYYY-MM-DD' });
/** Custom multipliers: within [0.01, 10]. Index figures are used as they are (never clamped); a custom table is bounded. */
const multiplierSchema = z
  .string()
  .refine((v) => isDecimalString(v), { message: 'must be a plain decimal string such as "0.8"' })
  .transform((v) => normalizeDecimal(v))
  .refine((v) => !isDecimalString(v) || (compareDecimal(v, '0.01') >= 0 && compareDecimal(v, '10') <= 0), { message: 'must be from 0.01 to 10' });
const currencySchema = z.string().regex(/^[A-Z]{3}$/, 'currency must be ISO 4217, e.g. "EUR"');

const specPriceSchema = z.union([
  nonNegativeDecimal,
  z.object({ amount: nonNegativeDecimal, currency: currencySchema }).strict(),
]);

const positiveDecimal = decimalSchema.refine((v) => !isDecimalString(v) || compareDecimal(v, '0') > 0, { message: 'must be above 0' });
// A strategy's maths runs in floating point: its base and rates are kept within plausible bounds (PRI-272)
const strategyBaseAmount = positiveDecimal.refine(strategyBaseInRange, { message: STRATEGY_BASE_MESSAGE });
const strategyExchangeRate = positiveDecimal.refine(strategyExchangeRateInRange, { message: STRATEGY_EXCHANGE_RATE_MESSAGE });

const targetsSchema = z.discriminatedUnion('type', [
  z
    .object({
      type: z.literal('strategy'),
      strategy: z.enum(SPEC_STRATEGIES),
      // territory may come from the product's baseTerritory (checked and filled in by specProductSchema / parsePricingSpec)
      base: z.object({ territory: territorySchema.optional(), amount: strategyBaseAmount, currency: currencySchema.optional() }).strict(),
      rounding: z.enum(SPEC_ROUNDINGS).optional(),
      territories: z.union([z.literal('all'), z.array(territorySchema).min(1)]).optional(),
      exchangeRates: z.record(currencySchema, strategyExchangeRate).optional(),
      exchangeRatesAsOf: dateSchema.optional(),
      multipliers: z.record(territorySchema, multiplierSchema).optional(),
      pppStaleness: z
        .object({
          mode: z.enum(['cap', 'inflate']).optional(),
          maxAgeYears: z.number().int().min(0).max(50).optional(),
          cpi: pppCpiTableSchema(territorySchema, positiveDecimal).optional(),
        })
        .strict()
        .optional(),
      includeLocalTax: z.boolean().optional(),
    })
    .strict()
    .superRefine((t, ctx) => {
      if (t.strategy === 'custom') {
        if (!t.multipliers || Object.keys(t.multipliers).length === 0) {
          ctx.addIssue({ code: 'custom', message: 'the custom strategy needs "multipliers" (territory -> multiplier) or, in the CLI, "multipliersFile"', path: ['multipliers'] });
        }
      } else if (t.multipliers) {
        ctx.addIssue({ code: 'custom', message: 'multipliers go with the custom strategy only', path: ['multipliers'] });
      }
      if (t.pppStaleness && t.strategy !== 'ppp' && t.strategy !== 'ppp-household' && t.strategy !== 'custom') {
        ctx.addIssue({ code: 'custom', message: 'pppStaleness goes with the ppp and ppp-household strategies, or custom (for the territories it fills from PPP)', path: ['pppStaleness'] });
      }
      if (t.exchangeRatesAsOf && !t.exchangeRates) ctx.addIssue({ code: 'custom', message: 'exchangeRatesAsOf goes with exchangeRates', path: ['exchangeRatesAsOf'] });
    }),
  z
    .object({
      type: z.literal('fixed'),
      prices: z.record(territorySchema, specPriceSchema),
      exchangeRates: z.record(currencySchema, positiveDecimal).optional(),
      exchangeRatesAsOf: dateSchema.optional(),
    })
    .strict()
    .refine((t) => !t.exchangeRatesAsOf || t.exchangeRates, { message: 'exchangeRatesAsOf goes with exchangeRates', path: ['exchangeRatesAsOf'] }),
  z
    .object({
      type: z.literal('percentOfCurrent'),
      percent: decimalSchema,
      territories: z.union([z.literal('all'), z.array(territorySchema).min(1)]).optional(),
      exchangeRates: z.record(currencySchema, positiveDecimal).optional(),
      exchangeRatesAsOf: dateSchema.optional(),
    })
    .strict()
    .refine((t) => !t.exchangeRatesAsOf || t.exchangeRates, { message: 'exchangeRatesAsOf goes with exchangeRates', path: ['exchangeRatesAsOf'] })
    // A malformed percent is already reported by decimalSchema; only range-check a real decimal
    .refine((t) => !isDecimalString(t.percent) || (compareDecimal(t.percent, '0') > 0 && compareDecimal(t.percent, '1000') <= 0), {
      message: 'percent must be above 0 and at most 1000',
      path: ['percent'],
    })
    .refine((t) => !isDecimalString(t.percent) || (t.percent.split('.')[1]?.length ?? 0) <= 4, { message: 'percent may have at most 4 decimal places', path: ['percent'] }),
]);

const specProductSchema = z
  .object({
    product: productRefSchema,
    baseTerritory: territorySchema.optional(),
    targets: targetsSchema,
    snap: z.enum(['nearest', 'floor', 'ceil']).optional(),
    startDate: z.string().refine((v) => isCalendarDate(v), { message: 'startDate must be a real date, YYYY-MM-DD' }).optional(),
    allowNewTerritories: z.boolean().optional(),
    preserveCurrentPrice: z.boolean().optional(),
    measure: z.enum(['customerPrice', 'proceeds']).optional(),
    commission: decimalSchema
      .refine((v) => !isDecimalString(v) || (compareDecimal(v, '0') >= 0 && compareDecimal(v, '1') < 0), { message: 'must be a fraction from 0 up to 1, e.g. "0.15"' })
      .optional(),
    consent: z
      .object({
        maxIncreaseWithoutConsent: z.boolean().optional(),
        billingPeriod: z.string().regex(/^P(?:\d+Y)?(?:\d+M)?(?:\d+W)?(?:\d+D)?$/, 'billingPeriod must be an ISO 8601 period such as "P1M" or "P1Y"').optional(),
        lastIncreaseAt: z.union([dateSchema, z.record(territorySchema, dateSchema)]).optional(),
      })
      .strict()
      .optional(),
  })
  .strict()
  .superRefine((entry, ctx) => {
    if (entry.targets.type !== 'strategy') return;
    const t = entry.targets;
    // The base territory is per product: the target's own, else the product's
    const base = t.base.territory ?? entry.baseTerritory;
    if (!base) {
      ctx.addIssue({ code: 'custom', message: "a strategy target needs a base territory: give targets.base.territory or the product's baseTerritory (there is no app-wide default)", path: ['targets', 'base', 'territory'] });
      return;
    }
    if (t.base.territory && entry.baseTerritory && t.base.territory !== entry.baseTerritory) {
      ctx.addIssue({ code: 'custom', message: `targets.base.territory (${t.base.territory}) and the product's baseTerritory (${entry.baseTerritory}) differ; give one`, path: ['targets', 'base', 'territory'] });
    }
    if (t.pppStaleness?.mode === 'inflate' && !t.pppStaleness.cpi?.[base]) {
      ctx.addIssue({ code: 'custom', message: `the inflate policy needs cpi for the base territory ${base}`, path: ['targets', 'pppStaleness', 'cpi'] });
    }
  });

export const pricingSpecSchema = z
  .object({
    kind: z.literal(PRICING_SPEC_KIND),
    schemaVersion: z.literal(PRICING_SPEC_SCHEMA_VERSION),
    app: appRefSchema,
    description: z.string().optional(),
    products: z.array(specProductSchema).min(1),
    freshness: z
      .object({
        maxAgeDays: z.partialRecord(z.enum(REFERENCE_DATA_IDS), z.number().int().min(0)).optional(),
        refuseStale: z.boolean().optional(),
      })
      .strict()
      .optional(),
  })
  .strict();

export class PricingSpecError extends Error {
  readonly code = 'INVALID_SPEC';
  constructor(public readonly issues: string[]) {
    super(`Invalid pricing spec:\n- ${issues.join('\n- ')}`);
    this.name = 'PricingSpecError';
  }
}

function productLabel(ref: ProductRef): string {
  if (ref.platform === 'apple') return `apple ${ref.type} ${ref.id}`;
  return ref.type === 'subscription' ? `google subscription ${ref.productId}/${ref.basePlanId}` : `google inapp ${ref.productId}`;
}

/** Rules the schema can't express. Returns problems; empty means valid. */
function checkSpecRules(spec: PricingSpec): string[] {
  const problems: string[] = [];
  const platform = 'bundleId' in spec.app ? 'apple' : 'google';
  const seen = new Set<string>();
  spec.products.forEach((entry, index) => {
    const where = `products.${index} (${productLabel(entry.product)})`;
    const key = JSON.stringify(entry.product);
    if (seen.has(key)) problems.push(`${where}: the product is listed twice`);
    seen.add(key);
    const storeName = (p: string) => (p === 'apple' ? 'App Store' : 'Google Play');
    if (entry.product.platform !== platform) problems.push(`${where}: a ${storeName(entry.product.platform)} product, but the spec is for an app on ${storeName(platform)}`);
    if (entry.product.platform === 'apple' && entry.product.type !== 'subscription') {
      problems.push(`${where}: Apple in-app purchase prices aren't supported by the planner yet`);
    }
    if (entry.startDate && entry.product.platform !== 'apple') problems.push(`${where}: startDate (scheduled prices) is Apple-only`);
    if (entry.targets.type === 'fixed' && Object.keys(entry.targets.prices).length === 0) {
      problems.push(`${where}: targets.prices is empty`);
    }
    if (entry.measure === 'proceeds' && entry.targets.type === 'percentOfCurrent') {
      problems.push(`${where}: measure "proceeds" works with fixed and strategy targets (a percent of the current price changes proceeds by about the same percent)`);
    }
    if (entry.measure === 'proceeds' && entry.targets.type === 'strategy' && entry.targets.includeLocalTax) {
      problems.push(`${where}: LOCAL_TAX_WITH_PROCEEDS: includeLocalTax and measure "proceeds" both take the local tax out (proceeds already leave it out); use one`);
    }
    if (entry.commission !== undefined && entry.product.platform !== 'google') {
      problems.push(`${where}: commission is Google Play only (App Store price points report their own proceeds)`);
    }
    if (entry.consent?.billingPeriod === 'P') problems.push(`${where}: consent.billingPeriod is empty`);
    if (isLongerThanAYear(entry.consent?.billingPeriod)) problems.push(`${where}: consent.billingPeriod is longer than a year; neither store bills such a period (annual is "P1Y")`);
  });
  return problems;
}

/** Parse and validate a pricing spec from JSON text or a parsed object. */
export function parsePricingSpec(input: string | unknown): PricingSpec {
  let raw: unknown = input;
  if (typeof input === 'string') {
    try {
      raw = JSON.parse(input);
    } catch {
      throw new PricingSpecError(['not valid JSON']);
    }
  }
  const result = pricingSpecSchema.safeParse(raw);
  if (!result.success) {
    throw new PricingSpecError(result.error.issues.map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`));
  }
  const spec = result.data as PricingSpec;
  // A strategy target without base.territory takes the product's own (the schema checked one exists)
  for (const entry of spec.products) {
    if (entry.targets.type === 'strategy' && !entry.targets.base.territory) entry.targets.base.territory = entry.baseTerritory!;
  }
  const problems = checkSpecRules(spec);
  if (problems.length > 0) throw new PricingSpecError(problems);
  return spec;
}

export interface SpecTargetResult {
  /** Unsnapped targets, keyed by alpha-2 territory */
  targets: Record<string, ResolveTarget>;
  /** Territories the spec names that get no target, and why */
  skipped: PlanSkip[];
  /** Notes per territory: a strategy's own (e.g. a suspect index figure), or a currency conversion */
  warnings?: Array<{ territory: string; message: string }>;
  /** Rates a fixed or percentOfCurrent target converted a moved territory's price with (for dataFreshness) */
  referenceData?: Array<'exchangeRates' | 'fallbackExchangeRates'>;
  /**
   * Territories with no exchange rate in the spec or the fallback table
   * (strategy targets, and territories the store moved to a new currency),
   * priced only if the caller reads the store's own conversion
   * (`options.storeRates`) and asks again. Set only when none were given.
   */
  needsStoreRates?: string[];
  /**
   * includeLocalTax without the store's figures (`options.storeRates`): the
   * targets are priced without the adjustment (with a warning); read the
   * store's figures and ask again.
   */
  needsStoreTax?: true;
  /** includeLocalTax: per adjusted territory, the factor applied (territory over base), its source and the target without it */
  localTax?: Record<string, LocalTaxTarget>;
  /** custom strategy: territories the table left out and priced with their PPP multiplier (static index), shown in table units */
  filled?: Record<string, Decimal>;
  /**
   * ppp strategy and custom's PPP fills: territories priced with PPP data older than the staleness policy
   * allows (cap, or inflate without a CPI ratio). Never skipped (board decision PRI-211); the plan marks the
   * PPP freshness entry stale, so refuseStale refuses it.
   */
  pppPastLimit?: string[];
  /**
   * strategy targets, only when asked for (`options.details`): each priced
   * territory's multiplier relative to the base territory (custom: the
   * table's ratio, or the PPP fill's), where it came from, and the exchange
   * rate's source. For previews; never hashed.
   */
  details?: Record<string, StrategyTargetDetail>;
}

/** One territory's local-tax adjustment (SpecTargetResult.localTax) */
export interface LocalTaxTarget {
  /** Territory factor over base factor, 6 decimal places */
  factor: Decimal;
  source: LocalTaxSource;
  /** The target the strategy gave before the adjustment */
  withoutLocalTax: Decimal;
}

/** How a strategy priced one territory (SpecTargetResult.details) */
export interface StrategyTargetDetail {
  /** Relative to the base territory, 4 decimal places */
  multiplier: Decimal;
  /** calculateRegionalPrice's multiplierSource; "ppp-fill" for a territory the custom table left out */
  source: string;
  /** Units of the territory's currency per USD, 6 significant decimals, and where the rate came from */
  exchangeRate?: Decimal;
  exchangeRateSource?: 'spec' | 'fallback' | 'store';
}

/**
 * Turn one spec entry into unsnapped per-territory targets against the
 * product's current state. Pure: no store access. A percent target on Apple
 * keeps the exact fraction (snapping happens against the price points); on
 * Play it is rounded to the currency's minor unit, since Play takes the
 * amount as given.
 */
export function specTargets(
  entry: PricingSpecProduct,
  state: ProductPriceState,
  options: { now?: Date; storeRates?: StoreExchangeRates; details?: boolean } = {}
): SpecTargetResult {
  const product = state.product;
  const targets: Record<string, ResolveTarget> = {};
  const skipped: PlanSkip[] = [];
  const skip = (territory: string, reason: PlanSkip['reason'], detail: string) => skipped.push({ product, territory, reason, detail });

  if (entry.targets.type === 'strategy') {
    const result = strategyTargets(entry.targets, state, skip, targets, skipped, options.now ?? new Date(), options.storeRates);
    if (options.details) return result;
    const { details: _details, ...rest } = result;
    void _details;
    return rest;
  }

  // A territory the store moved to a new billing currency is converted (board decision 2026-12-14: never skipped),
  // offline first as for strategies (PRI-197): the spec's exchangeRates, then the built-in fallback table, then
  // the store's own conversion read at plan time (`options.storeRates`, asked for through needsStoreRates)
  const specRates = entry.targets.exchangeRates;
  const primaryRates = specRates ? { rates: Object.fromEntries(Object.entries(specRates).map(([c, r]) => [c, decimalToNumber(r)])) } : { rates: FALLBACK_EXCHANGE_RATES };
  const rateOptions: ExchangeRateOptions = specRates
    ? {
        order: ['fallback', 'store'],
        primaryLabel: `the spec's exchangeRates${entry.targets.exchangeRatesAsOf ? ` of ${entry.targets.exchangeRatesAsOf}` : ''}`,
        ...(options.storeRates ? { store: options.storeRates } : {}),
      }
    : { order: ['store'], primaryLabel: `PricingKit's built-in fallback rates (${REFERENCE_DATA.fallbackExchangeRates.asOf})`, ...(options.storeRates ? { store: options.storeRates } : {}) };
  const warnings: Array<{ territory: string; message: string }> = [];
  const referenceData = new Set<'exchangeRates' | 'fallbackExchangeRates'>();
  const needsStoreRates: string[] = [];
  /** `amount` (in the old currency) in the territory's new one, or undefined (no rate anywhere; the store's conversion asked for) */
  const convertMoved = (amount: Decimal, change: CurrencyChange): CurrencyConversion | undefined => {
    const fromRate = exchangeRateFor(change.from, undefined, primaryRates, rateOptions);
    const toRate = exchangeRateFor(change.to, change.territory, primaryRates, rateOptions);
    if (!fromRate || !toRate) {
      if (!options.storeRates) needsStoreRates.push(change.territory);
      return undefined;
    }
    const used = [
      { currency: change.from, ...fromRate },
      { currency: change.to, ...toRate },
    ].filter((r) => r.currency !== 'USD');
    for (const r of used) {
      if (r.source === 'live') referenceData.add(specRates ? 'exchangeRates' : 'fallbackExchangeRates');
      if (r.source === 'fallback') referenceData.add('fallbackExchangeRates');
    }
    const source = [...new Set(used.map((r) => exchangeRateSourceLabel(r.source, rateOptions)))].join('; ');
    return convertAmount(amount, change.from, change.to, [{ rates: { [change.from]: fromRate.rate, [change.to]: toRate.rate }, source }]);
  };
  // Apple snaps to its ladder from the exact amount; Play takes the amount as given
  const roundForTarget = (amount: Decimal, currency: string) =>
    normalizeDecimal(product.platform === 'apple' ? amount : roundDecimal(amount, currencyScale(currency)));
  // Warnings are keyed by territory (the plan prefixes it): "billing now in USD (was ARS 9999)"
  const movedTo = (change: CurrencyChange) => describeCurrencyChange(change).slice(`${change.territory}: `.length);
  const result = (): SpecTargetResult => ({
    targets,
    skipped,
    ...(warnings.length > 0 ? { warnings } : {}),
    ...(referenceData.size > 0 ? { referenceData: [...referenceData].sort() } : {}),
    ...(needsStoreRates.length > 0 ? { needsStoreRates } : {}),
  });

  if (entry.targets.type === 'fixed') {
    for (const territory of Object.keys(entry.targets.prices).sort()) {
      const price = entry.targets.prices[territory];
      const known = state.territories[territory]?.currency || undefined;
      const amount = typeof price === 'string' ? price : price.amount;
      const currency = typeof price === 'string' ? known : price.currency;
      if (!currency) {
        skip(territory, 'INVALID_TARGET', 'territory has no price yet, so its currency is unknown; give { "amount", "currency" }');
        continue;
      }
      const change = territoryCurrencyChange(state.territories[territory]);
      // A bare amount (or one in the old currency) was written for the old currency: convert it into the new one
      if (change && (typeof price === 'string' || price.currency === change.from)) {
        const conversion = convertMoved(amount, change);
        if (!conversion) {
          skip(territory, 'CURRENCY_MISMATCH', `${describeCurrencyChange(change)}; no exchange rate from ${change.from} to ${change.to} in ${exchangeRateSourcesLabel(rateOptions)}: give { "amount", "currency": "${change.to}" } or "exchangeRates"`);
          continue;
        }
        targets[territory] = { currency: change.to, amount: roundForTarget(conversion.converted, change.to) };
        warnings.push({ territory, message: `${movedTo(change)}; the fixed price ${amount} was read as ${change.from} and ${describeConversion(conversion)}` });
        continue;
      }
      targets[territory] = { currency, amount };
    }
    return result();
  }

  const { percent } = entry.targets;
  const wanted =
    entry.targets.territories === undefined || entry.targets.territories === 'all'
      ? Object.keys(state.territories)
      : entry.targets.territories;
  for (const territory of [...new Set(wanted)].sort()) {
    const current = state.territories[territory];
    if (current?.problems?.current) {
      skip(territory, 'AMBIGUOUS_STATE', `current price can't be read unambiguously: ${current.problems.current}`);
      continue;
    }
    if (!current?.current) {
      skip(territory, 'NOT_CONFIGURED', 'territory has no current price to scale');
      continue;
    }
    const change = territoryCurrencyChange(current);
    let base = { currency: current.current.currency, amount: current.current.amount };
    if (change) {
      // A percentage of the old-currency price: convert that price into the new currency first
      const conversion = convertMoved(change.current.amount, change);
      if (!conversion) {
        skip(territory, 'CURRENCY_MISMATCH', `${describeCurrencyChange(change)}; no exchange rate from ${change.from} to ${change.to} in ${exchangeRateSourcesLabel(rateOptions)}: give "exchangeRates" or a fixed price in ${change.to}`);
        continue;
      }
      base = { currency: change.to, amount: conversion.converted };
      warnings.push({ territory, message: `${movedTo(change)}; ${describeConversion(conversion)}, then took ${normalizeDecimal(percent)}% of it` });
    }
    const scaled = multiplyDecimal(base.amount, percent);
    const scale = product.platform === 'apple' ? 8 : currencyScale(base.currency);
    targets[territory] = { currency: base.currency, amount: normalizeDecimal(divideDecimal(scaled, '100', scale)) };
  }
  return result();
}

/**
 * Strategy targets: the base price spread to each territory with
 * calculateRegionalPrice (the same maths as the web app's bulk pricing),
 * in the currency the territory is priced in now. A territory with no
 * price yet has no known currency and is skipped; so is one the strategy
 * can't price (no exchange rate).
 */
function strategyTargets(
  t: StrategyTargets,
  state: ProductPriceState,
  skip: (territory: string, reason: PlanSkip['reason'], detail: string) => void,
  targets: Record<string, ResolveTarget>,
  skipped: PlanSkip[],
  now: Date,
  storeRates: StoreExchangeRates | undefined
): SpecTargetResult {
  const platform = state.product.platform;
  const baseState = state.territories[t.base.territory];
  // The base territory's billing currency now (it differs from its stored price's after a store currency change)
  const baseCurrency = t.base.currency ?? (baseState?.currency || undefined) ?? baseState?.current?.currency;
  const custom = t.strategy === 'custom' ? (t.multipliers ?? {}) : undefined;
  // custom without a territory list prices the territories in its table
  const wanted =
    t.territories === undefined
      ? custom
        ? Object.keys(custom)
        : Object.keys(state.territories)
      : t.territories === 'all'
        ? Object.keys(state.territories)
        : t.territories;
  if (!baseCurrency) {
    for (const territory of [...new Set(wanted)].sort()) {
      skip(territory, 'INVALID_TARGET', `the base territory ${t.base.territory} has no price, so its currency is unknown; give base.currency`);
    }
    return { targets, skipped };
  }
  const rounding = t.rounding ?? (platform === 'apple' ? 'none' : 'nearest-99');
  // Offline first (board decision PRI-197: a currency without a rate is never skipped): the spec's
  // exchangeRates, then the built-in fallback table, then the store's own conversion read at plan time
  const rates: DynamicExchangeRates = t.exchangeRates
    ? { base: 'USD', fetchedAt: t.exchangeRatesAsOf ?? '', rates: Object.fromEntries(Object.entries(t.exchangeRates).map(([c, r]) => [c, decimalToNumber(r)])) }
    : { base: 'USD', fetchedAt: REFERENCE_DATA.fallbackExchangeRates.asOf, rates: FALLBACK_EXCHANGE_RATES };
  const rateOptions: ExchangeRateOptions = t.exchangeRates
    ? { order: ['fallback', 'store'], primaryLabel: "the spec's exchangeRates", ...(storeRates ? { store: storeRates } : {}) }
    : { order: ['store'], primaryLabel: `PricingKit's built-in fallback rates (${REFERENCE_DATA.fallbackExchangeRates.asOf})`, ...(storeRates ? { store: storeRates } : {}) };
  const needsStoreRates: string[] = [];
  const details: Record<string, StrategyTargetDetail> = {};
  const baseAmount = decimalToNumber(t.base.amount);
  const warnings: Array<{ territory: string; message: string }> = [];
  // Include local tax (PRI-265): the store's own figures, read at plan time with its conversion; without
  // them (or with none for the base territory) every territory is priced unadjusted, with one warning
  const localTaxTargets: Record<string, LocalTaxTarget> = {};
  if (t.includeLocalTax) {
    const base = localTaxForBase(localTaxFactors(storeRates), platform === 'apple' ? 'app-store' : 'google-play', [t.base.territory]);
    if (base.warning) warnings.push({ territory: t.base.territory, message: base.warning.slice(`${t.base.territory}: `.length) });
    if (base.localTax) rateOptions.localTax = base.localTax;
  }

  // PPP data older than the policy allows: used with a warning (cap) or inflated by relative CPI
  // ppp: the static index's one data year; ppp-household: each territory's own figure year
  const household = t.strategy === 'ppp-household';
  const householdYear = (territory: string) => (Object.hasOwn(HOUSEHOLD_PPP_INDEX, territory) ? HOUSEHOLD_PPP_INDEX[territory].year : undefined);
  if (household) refuseRatiosOverYears(t, now, householdYear, wanted);
  const ppp = t.strategy === 'ppp' ? pppAdjustments(t, now) : household ? pppAdjustments(t, now, householdYear) : undefined;
  const baseMultiplier = custom ? decimalToNumber(custom[t.base.territory] ?? '1') : 1;
  // Territories the custom table leaves out are priced from their PPP multiplier (static index), never skipped.
  // The spec's PPP staleness policy applies to them as to the ppp strategy: inflate by relative CPI, and data
  // the cap policy would refuse is still used (no skips), with a warning saying so.
  const fillStaleness = custom ? pppAdjustments(t, now) : undefined;
  const fillNotes: Record<string, string> = {};
  const fillPastLimit = new Set<string>();
  const pastLimit = new Set<string>();
  const filled = custom
    ? fillMissingMultipliers(custom, t.base.territory, wanted, (territory) => {
        const currency = state.territories[territory]?.currency || undefined;
        const relative = pppFillMultiplier(territory, t.base.territory, undefined, currency ? { [territory]: currency } : undefined, rates, baseCurrency, rateOptions);
        const adjustment = fillStaleness!(territory);
        if (!adjustment.ok) {
          fillNotes[territory] = `${adjustment.reason}; the PPP fill uses it anyway (no skips)`;
          fillPastLimit.add(territory);
          return relative;
        }
        if (adjustment.stale) fillNotes[territory] = `PPP fill: ${adjustment.note}`;
        return relative * adjustment.factorRatio;
      })
    : {};

  for (const territory of [...new Set(wanted)].sort()) {
    const current = state.territories[territory];
    const currency = current?.currency || undefined;
    if (!currency) {
      skip(territory, 'NOT_CONFIGURED', 'territory has no price yet, so its currency is unknown');
      continue;
    }
    let customMultiplier: number | undefined;
    if (custom) {
      // A filled territory is priced with its unclamped PPP ratio; only the base territory falls to 1
      const fill = filled[territory];
      customMultiplier = fill ? fill.relative : decimalToNumber(custom[territory] ?? '1') / baseMultiplier;
      if (fill && fillNotes[territory]) warnings.push({ territory, message: fillNotes[territory] });
      if (fill && fillPastLimit.has(territory)) pastLimit.add(territory);
    }
    let dynamicPPP: DynamicPPPData | undefined;
    if (ppp) {
      const adjustment = ppp(territory);
      if (!adjustment.ok) {
        // Past the staleness limit (cap, or inflate without this territory's CPI ratio): priced with the
        // stale figure anyway (board decision PRI-211: no skips), with a warning; refuseStale refuses the plan
        warnings.push({ territory, message: `${adjustment.reason}; priced with it anyway (no skips)` });
        pastLimit.add(territory);
      } else if (adjustment.stale) {
        const entry = getPricingIndexEntry(territory);
        // Used as it is (no clamp): calculateRegionalPrice warns when it looks suspect
        if (household) {
          const multiplier = HOUSEHOLD_PPP_INDEX[territory].pppMultiplier * adjustment.factorRatio;
          dynamicPPP = { [territory]: { pppMultiplier: entry.pppMultiplier, source: 'static', household: { pppMultiplier: multiplier, source: 'static' } } };
        } else {
          const multiplier = entry.pppMultiplier * adjustment.factorRatio;
          dynamicPPP = { [territory]: { pppMultiplier: multiplier, source: 'static' } };
        }
        warnings.push({ territory, message: adjustment.note });
      }
    }
    const price = calculateRegionalPrice(baseAmount, territory, t.strategy, rounding, customMultiplier, dynamicPPP, { [territory]: currency }, rates, baseCurrency, t.base.territory, undefined, rateOptions);
    if (price.error === 'MISSING_EXCHANGE_RATE' && !storeRates) needsStoreRates.push(territory);
    if (price.error || !Number.isFinite(price.rawPrice) || price.rawPrice <= 0) {
      skip(territory, 'INVALID_TARGET', price.errorMessage ?? `the ${t.strategy} strategy gave no price`);
      continue;
    }
    if (price.rawPrice > MAX_STRATEGY_TARGET) {
      // Too large for a float to hold its minor units (from 1e21 it can't even print as a decimal): a spec
      // problem, reported per territory instead of failing the plan (PRI-272)
      skip(territory, 'INVALID_TARGET', `the ${t.strategy} strategy gave ${currency} ${price.rawPrice.toPrecision(3)}, too large to be a price; check base.amount and exchangeRates`);
      continue;
    }
    targets[territory] = { currency, amount: normalizeDecimal(decimalFromNumber(price.rawPrice, currencyScale(currency))) };
    if (price.localTaxFactor !== undefined && price.localTaxSource && price.priceWithoutLocalTax) {
      localTaxTargets[territory] = {
        factor: normalizeDecimal(decimalFromNumber(price.localTaxFactor, 6)),
        source: price.localTaxSource,
        withoutLocalTax: normalizeDecimal(moneyToDecimal(price.priceWithoutLocalTax.units, price.priceWithoutLocalTax.nanos)),
      };
    }
    details[territory] = {
      multiplier: normalizeDecimal(decimalFromNumber(price.multiplier, 4)),
      source: custom && filled[territory] ? 'ppp-fill' : (price.multiplierSource ?? t.strategy),
      ...(Number.isFinite(price.exchangeRate) && price.exchangeRate > 0 ? { exchangeRate: normalizeDecimal(decimalFromNumber(price.exchangeRate, 6)) } : {}),
      ...(price.exchangeRateSource ? { exchangeRateSource: price.exchangeRateSource === 'live' ? (t.exchangeRates ? 'spec' : 'fallback') : price.exchangeRateSource } : {}),
    };
    // The plan names the territory itself: drop the strategy's own "XX: " prefix
    for (const message of price.warnings ?? []) warnings.push({ territory, message: message.startsWith(`${territory}: `) ? message.slice(territory.length + 2) : message });
  }
  const usedFills = Object.fromEntries(Object.entries(filled).filter(([territory]) => territory in targets).map(([territory, fill]) => [territory, fill.table]));
  const pppPastLimit = [...pastLimit].filter((territory) => territory in targets).sort();
  return {
    targets,
    skipped,
    ...(warnings.length > 0 ? { warnings } : {}),
    ...(Object.keys(usedFills).length > 0 ? { filled: usedFills } : {}),
    ...(needsStoreRates.length > 0 ? { needsStoreRates } : {}),
    ...(pppPastLimit.length > 0 ? { pppPastLimit } : {}),
    ...(t.includeLocalTax && !storeRates ? { needsStoreTax: true as const } : {}),
    ...(Object.keys(localTaxTargets).length > 0 ? { localTax: localTaxTargets } : {}),
    details,
  };
}

/**
 * Per territory: may the static PPP data be used (and scaled by how much)
 * under the spec's staleness policy? `dataYearOf` gives a territory's figure
 * year (default: the GDP index's one year); a territory without one (no
 * figure: priced with the default multiplier, with a warning) is fresh.
 * CPI ratios divide by the base's one ratio; CPI levels by year compare the
 * territory and the base over the territory's own data year, up to the
 * earlier of their latest years (as /api/ppp does, PRI-270).
 */
function pppAdjustments(t: StrategyTargets, now: Date, dataYearOf: (territory: string) => number | undefined = () => REFERENCE_DATA.ppp.dataYear!) {
  const policy = { mode: t.pppStaleness?.mode ?? 'cap', maxAgeYears: t.pppStaleness?.maxAgeYears ?? DEFAULT_PPP_MAX_AGE_YEARS };
  const cpi = t.pppStaleness?.cpi ?? {};
  const base = t.base.territory;
  const currentYear = now.getUTCFullYear();
  if (isCpiLevelsTable(cpi)) {
    const series = (territory: string): Record<number, number> | undefined =>
      cpi[territory] ? Object.fromEntries(Object.entries(cpi[territory]).map(([year, level]) => [Number(year), decimalToNumber(level)])) : undefined;
    return (territory: string): PppStalenessResult => {
      const dataYear = dataYearOf(territory) ?? currentYear;
      const own = series(territory);
      const baseSeries = series(base);
      const endYear = Math.min(latestCpiYear(own, dataYear) ?? -Infinity, latestCpiYear(baseSeries, dataYear) ?? -Infinity);
      // No later year in either series: no CPI to inflate with (past the limit), never a x1 "inflation"
      const span = endYear > dataYear ? { cpiRatio: cpiRatioSince(own, dataYear, endYear), baseCpiRatio: cpiRatioSince(baseSeries, dataYear, endYear) } : {};
      const result = pppStalenessAdjustment(dataYear, currentYear, policy, span);
      if (result.ok) return result.stale ? { ...result, note: `${result.note} (CPI ${dataYear} to ${endYear})` } : result;
      if (policy.mode !== 'inflate') return result;
      const who = territory === base ? `the base territory ${base}` : `${territory} and the base territory ${base}`;
      return { ...result, reason: `PPP data from ${dataYear} is ${result.ageYears} years old and the CPI levels given don't cover ${dataYear} and a later year for ${who}` };
    };
  }
  const ratios = cpi as Record<string, Decimal>;
  const baseCpi = ratios[base];
  return (territory: string) =>
    pppStalenessAdjustment(dataYearOf(territory) ?? currentYear, currentYear, policy, {
      ...(ratios[territory] ? { cpiRatio: decimalToNumber(ratios[territory]) } : {}),
      ...(baseCpi ? { baseCpiRatio: decimalToNumber(baseCpi) } : {}),
    });
}

/**
 * CPI ratios hold one span per territory, so the base's one ratio fits only
 * one data year: with territories whose figures are from different years
 * (household PPP), refuse ratios when the stale ones' years differ (board
 * decision PRI-270); CPI levels by year price them.
 */
function refuseRatiosOverYears(t: StrategyTargets, now: Date, dataYearOf: (territory: string) => number | undefined, territories: string[]) {
  const staleness = t.pppStaleness;
  if (staleness?.mode !== 'inflate' || !staleness.cpi || isCpiLevelsTable(staleness.cpi)) return;
  const maxAgeYears = staleness.maxAgeYears ?? DEFAULT_PPP_MAX_AGE_YEARS;
  const byYear = new Map<number, string[]>();
  for (const territory of [...new Set(territories)].sort()) {
    const year = dataYearOf(territory);
    if (year === undefined || now.getUTCFullYear() - year <= maxAgeYears) continue;
    byYear.set(year, [...(byYear.get(year) ?? []), territory]);
  }
  if (byYear.size < 2) return;
  const groups = [...byYear.keys()].sort((a, b) => a - b).map((year) => `${year} (${byYear.get(year)!.join(', ')})`);
  const listed = `${groups.slice(0, -1).join(', ')} and ${groups[groups.length - 1]}`;
  throw new PricingSpecError([
    `targets.pppStaleness.cpi: CPI ratios fit one data year, but the stale territories' household PPP data is from ${listed}; give CPI levels by year instead ({ "${t.base.territory}": { "<year>": "<CPI>", ... } }, for every territory), so each is compared with the base territory over its own years`,
  ]);
}