// Planning offers on in-app purchases (PRI-253): Google Play one-time product
// offers and App Store in-app purchase offer codes, from the `inAppOffers`
// list of a pricingkit.offerPlanSpec. Pure: the adapters read the product's
// prices, its offers and (App Store) its price ladders, then call
// planInAppOfferChanges.
//
// Pricing uses the shared OfferPricingRule (`pricingSchema` in offers.ts,
// extended by PRI-257: `strategy`, and `rounding` on percentOfCurrent / fixed;
// a strategy target is priced as a fixed one, `base.amount` being the offer
// price itself); the in-app refusals are checked after parsing:
//   - `free` is refused (neither store has a free in-app purchase offer);
//   - percentOfCurrent must use basis perPeriod (an in-app purchase has no
//     billing period);
//   - play.relativeDiscount / play.absoluteDiscount are Google Play-only raw
//     inputs.
// Google Play (board decision 2026-12-30): one-time product offers have no
// fixed-price field, so a percentOfCurrent or fixed target becomes an exact
// per-region absoluteDiscount = base price - target, range-checked with the
// PRI-190 rules (a target below Play's minimum is raised to it; a target not
// below the base takes one minor unit under it, at least the minimum; with no
// room for any discount the region is offered at the purchase option's price,
// with a warning: never a skip for its price range). A region whose stored
// price is in a currency Play no longer bills it in is converted first (the
// conversion chain of currency-change.ts); only a region with no rate is
// skipped (CURRENCY_MISMATCH).
// App Store: each territory's target snaps to the in-app purchase's own price
// points (NEAREST_PRICE_POINT / NOT_BELOW_CURRENT warnings, never a skip). An
// offer code's prices and eligibility can't change after it is created
// (PRICES_IMMUTABLE), and PricingKit never creates code batches.

import { z } from 'zod';
import { changeSetHash, checkChangeSetRules, ChangeSetValidationError, type ChangeSet, type PlanSkip } from './changeset';
import { compareDecimal, divideDecimal, isDecimalString, multiplyDecimal, normalizeDecimal, roundDecimal, subtractDecimal, type Decimal } from './decimal';
import { productKey, type AppRef, type ProductPriceState, type ProductRef } from './model';
import { pricingSchema, type OfferPricingRule, type OfferTerritoryPrice, type StoreOffer } from './offers';
import { deriveOfferPrices, deriveOfferPricesFromTargets, type OfferTargetDerivation, type PriceLadder } from './offer-derivation';
import { describeStrategyOffer, strategyOfferTargets, type StrategyOfferTargets } from './offer-strategy';
import type { OfferStrategyPreview } from './offer-plan';
import type { StoreExchangeRates } from './strategies';
import { snapToPricePoints } from './snap';
import { checkPlayPriceRange } from './play-price-ranges';
import { BUILT_IN_CONVERSION_RATES, convertAmount, describeConversion, type ConversionRates } from './currency-change';
import { currencyScale, roundOfferAmount } from './rounding';
import { isRfc3339Timestamp, MAX_PLAY_OFFER_TAGS, PLAY_OFFER_ID_PATTERN, playOfferTagSchema } from './play-offers';
import {
  APPLE_IAP_OFFER_CODE_ELIGIBILITIES,
  APPLE_IAP_OFFER_CODE_KIND,
  computeInAppOfferIdempotencyKey,
  MAX_PLAY_REDEMPTION_LIMIT,
  PLAY_ONE_TIME_OFFER_KIND,
  sameInAppOfferContent,
  type AppleIapOfferCodeEligibility,
  type AppleIapOfferCodeState,
  type InAppOfferKind,
  type InAppOfferOp,
  type InAppOfferState,
  type PlayOneTimeOfferRegion,
  type PlayOneTimeOfferState,
} from './inapp-offers';
import type { OfferPlan, OfferRefusalCode } from './offer-plan';

// ---------------------------------------------------------------------------
// The spec

export interface InAppOfferSpec {
  /** The offer's key: Play offerId (lower-case letters, digits, hyphens) or the App Store offer code name */
  id: string;
  kind: InAppOfferKind;
  /** Play product ID, or the App Store product ID (SKU) */
  product: string;
  name?: string;
  pricing: OfferPricingRule;
  /** Territories (alpha-2) to price; 'all' = every territory the product is priced in */
  territories: 'all' | string[];
  apple?: { eligibilities: AppleIapOfferCodeEligibility[] };
  play?: {
    /** Default ACTIVE; DRAFT creates it without activating */
    state?: 'ACTIVE' | 'DRAFT';
    tags?: string[];
    allowTagRemoval?: boolean;
    /** RFC 3339; absent keeps the offer's, null clears it */
    startTime?: string | null;
    endTime?: string | null;
    /** 1-50; absent keeps the offer's, null = unlimited */
    redemptionLimit?: number | null;
    /** Pin a regions version instead of Play's current one */
    regionsVersion?: string;
  };
}

const timeSchema = z.string().refine(isRfc3339Timestamp, { message: 'must be an RFC 3339 timestamp such as "2027-01-31T00:00:00Z"' }).nullable().optional();

export const inAppOfferSpecSchema = z
  .object({
    id: z.string().min(1).max(200),
    kind: z.enum([PLAY_ONE_TIME_OFFER_KIND, APPLE_IAP_OFFER_CODE_KIND]),
    product: z.string().min(1).max(200),
    name: z.string().min(1).max(200).optional(),
    pricing: pricingSchema,
    territories: z.union([z.literal('all'), z.array(z.string().regex(/^[A-Z]{2}$/, 'territory must be ISO 3166-1 alpha-2, e.g. "GB"')).min(1)]).default('all'),
    apple: z.object({ eligibilities: z.array(z.enum(APPLE_IAP_OFFER_CODE_ELIGIBILITIES)).min(1) }).strict().optional(),
    play: z
      .object({
        state: z.enum(['ACTIVE', 'DRAFT']).optional(),
        tags: z.array(playOfferTagSchema).max(MAX_PLAY_OFFER_TAGS).optional(),
        allowTagRemoval: z.boolean().optional(),
        startTime: timeSchema,
        endTime: timeSchema,
        redemptionLimit: z.number().int().min(1).max(MAX_PLAY_REDEMPTION_LIMIT).nullable().optional(),
        regionsVersion: z.string().min(1).max(50).optional(),
      })
      .strict()
      .optional(),
  })
  .strict();

/** Rules the schema can't express; empty means valid. `app` decides the store. */
export function inAppOfferSpecProblems(spec: InAppOfferSpec, app?: AppRef): string[] {
  const problems: string[] = [];
  const play = spec.kind === PLAY_ONE_TIME_OFFER_KIND;
  if (app && play !== 'packageName' in app) {
    problems.push(play ? 'a Google Play one-time product offer belongs to a Google Play app (packageName)' : 'an App Store in-app purchase offer code belongs to an App Store app (bundleId)');
  }
  const pricing = spec.pricing;
  if (pricing.type === 'free') problems.push("pricing: free is not available for in-app purchase offers; use a discount");
  if (pricing.type === 'percentOfCurrent' && pricing.basis !== 'perPeriod') problems.push('pricing: an in-app purchase has no billing period; use basis perPeriod');
  if (!play && (pricing.type === 'play.relativeDiscount' || pricing.type === 'play.absoluteDiscount')) problems.push(`pricing: ${pricing.type} is Google Play-only`);
  if (pricing.type === 'play.relativeDiscount' && isDecimalString(pricing.fraction) && (compareDecimal(pricing.fraction, '0') <= 0 || compareDecimal(pricing.fraction, '1') >= 0)) {
    problems.push('pricing: fraction must be above 0 and below 1 ("0.25" = 25% off)');
  }
  // Play takes the fraction as a JSON number: more places than a double keeps would never read back equal
  if (pricing.type === 'play.relativeDiscount' && isDecimalString(pricing.fraction) && (normalizeDecimal(pricing.fraction).split('.')[1]?.length ?? 0) > 4) {
    problems.push('pricing: fraction has at most 4 decimal places ("0.1234" = 12.34% off)');
  }
  if (play) {
    if (!PLAY_OFFER_ID_PATTERN.test(spec.id)) problems.push(`id "${spec.id}" must be lower-case letters, digits and hyphens (at most 63), Play's offer ID rule`);
    if (spec.apple) problems.push('apple settings are for App Store offer codes');
    const p = spec.play;
    if (p?.startTime && p?.endTime && Date.parse(p.endTime) <= Date.parse(p.startTime)) problems.push('play.endTime must be after play.startTime');
    if (p?.tags && new Set(p.tags).size !== p.tags.length) problems.push('play.tags must be unique');
  } else {
    if (!spec.apple) problems.push('apple.eligibilities is required (NON_SPENDER, ACTIVE_SPENDER, CHURNED_SPENDER)');
    if (spec.play) problems.push('play settings are for Google Play one-time product offers');
  }
  return problems;
}

// ---------------------------------------------------------------------------
// The plan

export interface InAppOfferPreviewRow {
  territory: string;
  currency: string;
  /** The product's current price there (in `currency`, converted when the region's billing currency moved) */
  currentPrice: Decimal | null;
  /** The rule's unsnapped target */
  target: Decimal | null;
  /** App Store: the price point used. Play: base - discount (an estimate for a relative discount) */
  offerPrice: Decimal | null;
  /** Play: the amount off sent */
  discount?: Decimal;
  pricePointId?: string;
  /** Warning codes (RAISED_TO_STORE_MINIMUM, NOT_BELOW_CURRENT, NEAREST_PRICE_POINT, CONVERTED, ...) */
  flags: string[];
}

export interface InAppOfferPlanEntry {
  product: ProductRef;
  kind: InAppOfferKind;
  specId: string;
  key: string;
  name?: string;
  action: 'create' | 'update' | 'activate' | 'none' | 'refused';
  opId?: string;
  before: InAppOfferState | null;
  after: InAppOfferState | null;
  rows: InAppOfferPreviewRow[];
  refusals: Array<{ code: OfferRefusalCode; message: string }>;
  warnings: string[];
  /** Strategy pricing (PRI-257): how each territory's target was computed */
  strategy?: OfferStrategyPreview;
}

export interface InAppOfferPlanInput {
  spec: InAppOfferSpec;
  /** Resolved by the adapter: Play with purchaseOptionId, App Store with the resource id and productId */
  product: ProductRef;
  /** The product's current prices */
  base: ProductPriceState;
  /** The product's offers as read now */
  existing: StoreOffer[];
  /** App Store: the in-app purchase's price points per territory */
  ladders?: Record<string, PriceLadder>;
  /** Play: the regions version to send (the spec's, else Play's current one) */
  regionsVersion?: string;
  /** Play: conversion sources after the built-in rates (Play's own conversion) */
  conversionRates?: ConversionRates[];
  /** Strategy pricing: the plan's time (judges PPP staleness) */
  now?: Date;
  /** Strategy pricing: the store's own conversion, for currencies no offline rate covers */
  storeRates?: StoreExchangeRates;
}

/** The in-app part of an offer plan; planOfferChanges numbers its ops after the subscription offers' */
export interface InAppOfferPlanPart {
  ops: Array<Omit<InAppOfferOp, 'id'>>;
  entries: InAppOfferPlanEntry[];
  skipped: PlanSkip[];
  /** Warnings by index into `ops` */
  warnings: Array<{ index: number; message: string }>;
}

interface Derived {
  rows: InAppOfferPreviewRow[];
  skipped: PlanSkip[];
  warnings: string[];
  strategy?: OfferStrategyPreview;
}

/**
 * A strategy rule's targets for the offer's territories (PRI-257), with the
 * territories it can't price already skipped and its plan warnings (how it
 * was priced, PPP fills, suspect or stale data) added to `out`.
 */
function strategyTargetsFor(input: InAppOfferPlanInput, territories: string[], out: Derived, platform: 'apple' | 'google'): StrategyOfferTargets | undefined {
  const rule = input.spec.pricing;
  if (rule.type !== 'strategy') return undefined;
  const computed = strategyOfferTargets(rule, input.base, {
    territories,
    ...(input.now ? { now: input.now } : {}),
    ...(input.storeRates ? { storeRates: input.storeRates } : {}),
  });
  for (const s of computed.skipped) out.skipped.push({ ...s, product: input.product, offerKey: input.spec.id });
  out.warnings.push(...describeStrategyOffer(rule, computed, platform), ...computed.warnings.map((w) => `${w.territory}: ${w.message}`));
  return computed;
}

function strategyPreview(input: InAppOfferPlanInput, computed: StrategyOfferTargets, derivation?: OfferTargetDerivation): OfferStrategyPreview | undefined {
  const rule = input.spec.pricing;
  if (rule.type !== 'strategy') return undefined;
  return {
    strategy: rule.strategy,
    base: rule.base,
    ...(derivation ? { derivation } : {}),
    filled: computed.filled,
    pppPastLimit: computed.pppPastLimit,
    needsStoreRates: computed.needsStoreRates,
    referenceData: computed.referenceData,
    territories: computed.details,
  };
}

function scope(spec: InAppOfferSpec, base: ProductPriceState): string[] {
  const priced = Object.keys(base.territories);
  const fixed = spec.pricing.type === 'fixed' ? Object.keys(spec.pricing.prices) : spec.pricing.type === 'play.absoluteDiscount' ? Object.keys(spec.pricing.amounts) : undefined;
  const wanted = spec.territories === 'all' ? (fixed ?? priced) : spec.territories;
  return [...new Set(wanted)].sort();
}

const fitsScale = (amount: Decimal, currency: string) => (normalizeDecimal(amount).split('.')[1]?.length ?? 0) <= currencyScale(currency);
const minorUnit = (currency: string) => (currencyScale(currency) === 0 ? '1' : `0.${'0'.repeat(currencyScale(currency) - 1)}1`);

// ---------------------------------------------------------------------------
// Google Play: per-region discount configs

function derivePlay(input: InAppOfferPlanInput): Derived & { regions: Record<string, PlayOneTimeOfferRegion> } {
  const { spec, base, product } = input;
  const out: Derived & { regions: Record<string, PlayOneTimeOfferRegion> } = { rows: [], skipped: [], warnings: [], regions: {} };
  const skip = (territory: string, reason: PlanSkip['reason'], detail: string) => out.skipped.push({ product, territory, offerKey: spec.id, reason, detail });
  const sources = [BUILT_IN_CONVERSION_RATES, ...(input.conversionRates ?? [])];
  const pricing = spec.pricing;
  const regions = scope(spec, base);
  const computed = strategyTargetsFor(input, regions, out, 'google');
  const strategySkipped = new Set(computed?.skipped.map((s) => s.territory));
  if (computed) out.strategy = strategyPreview(input, computed);

  for (const region of regions) {
    if (strategySkipped.has(region)) continue;
    const state = base.territories[region];
    if (!state) {
      skip(region, 'NOT_CONFIGURED', `${region} is not in the purchase option's regions`);
      continue;
    }
    if (state.problems?.current) {
      skip(region, 'AMBIGUOUS_STATE', `${region} price can't be read: ${state.problems.current}`);
      continue;
    }
    if (!state.current) {
      skip(region, 'NOT_CONFIGURED', `${region} has no price`);
      continue;
    }
    const currency = state.currency || state.current.currency;
    const scale = currencyScale(currency);
    const row: InAppOfferPreviewRow = { territory: region, currency, currentPrice: null, target: null, offerPrice: null, flags: [] };
    const warn = (code: string, message: string) => {
      if (!row.flags.includes(code)) row.flags.push(code);
      out.warnings.push(`${region}: ${message}`);
    };
    let baseAmount = normalizeDecimal(state.current.amount);
    if (state.current.currency !== currency) {
      const conversion = convertAmount(baseAmount, state.current.currency, currency, sources);
      if (!conversion) {
        skip(region, 'CURRENCY_MISMATCH', `${region} is billed in ${currency} now (its price is ${state.current.currency} ${baseAmount}) and no rate converts it`);
        continue;
      }
      baseAmount = normalizeDecimal(roundDecimal(conversion.converted, scale));
      warn('CONVERTED', `billing now in ${currency} (was ${state.current.currency} ${state.current.amount}); base converted: ${describeConversion(conversion)}`);
    }
    row.currentPrice = baseAmount;
    /**
     * A spec's fixed price or amount off for this region, in the offer's
     * currency: when the region's billing currency moved, the amount is read
     * in the old currency (checked against its minor unit) and converted,
     * rounded to the new one's (as `ruleAmount` in play-offer-plan.ts).
     */
    const ruleAmount = (amount: Decimal, what: string): Decimal | undefined => {
      const writtenIn = state.current!.currency;
      if (!fitsScale(amount, writtenIn)) {
        skip(region, 'INVALID_TARGET', `${amount} has more decimals than ${writtenIn} allows (${currencyScale(writtenIn)})`);
        return undefined;
      }
      if (writtenIn === currency) return normalizeDecimal(amount);
      const converted = convertAmount(amount, writtenIn, currency, sources);
      if (!converted) {
        skip(region, 'CURRENCY_MISMATCH', `${region} is billed in ${currency} now and no rate converts the spec's ${what} from ${writtenIn}`);
        return undefined;
      }
      const rounded = normalizeDecimal(roundDecimal(converted.converted, scale));
      warn('CURRENCY_CONVERTED', `the spec's ${what} ${describeConversion(converted)}, rounded to ${currency} ${rounded}`);
      return rounded;
    };

    if (pricing.type === 'play.relativeDiscount') {
      const fraction = normalizeDecimal(pricing.fraction);
      out.regions[region] = { availability: 'AVAILABLE', price: { type: 'relativeDiscount', fraction } };
      row.offerPrice = normalizeDecimal(roundDecimal(multiplyDecimal(baseAmount, subtractDecimal('1', fraction)), scale));
      out.rows.push(row);
      continue;
    }

    let target: Decimal;
    if (pricing.type === 'percentOfCurrent') {
      const mode = pricing.snap === 'floor' ? 'floor' : pricing.snap === 'ceil' ? 'ceil' : 'half-up';
      // base x percent / 100, rounded to the currency by the rule's snap side; or (PRI-257) to the rule's price ending
      target = pricing.rounding && pricing.rounding !== 'none'
        ? roundOfferAmount(divideDecimal(multiplyDecimal(baseAmount, pricing.percent), '100', scale + 2), pricing.rounding, currency)
        : normalizeDecimal(divideDecimal(multiplyDecimal(baseAmount, pricing.percent), '100', scale, mode));
    } else if (pricing.type === 'strategy') {
      // Priced in the region's live currency (strategyOfferTargets), then the same rules as a fixed price
      const t = computed?.targets[region];
      if (!t) {
        skip(region, 'NO_TARGET', `the ${pricing.strategy} strategy gives no price for ${region}`);
        continue;
      }
      if (t.currency !== currency) {
        skip(region, 'CURRENCY_MISMATCH', `the strategy priced ${region} in ${t.currency}, but it is billed in ${currency}`);
        continue;
      }
      target = normalizeDecimal(t.amount);
    } else if (pricing.type === 'fixed') {
      const amount = pricing.prices[region];
      if (amount === undefined) {
        skip(region, 'NO_TARGET', `the spec gives no price for ${region}`);
        continue;
      }
      const price = ruleAmount(amount, 'price');
      if (price === undefined) continue;
      target = roundOfferAmount(price, pricing.rounding, currency);
    } else if (pricing.type === 'play.absoluteDiscount') {
      const amount = pricing.amounts[region];
      if (amount === undefined) {
        skip(region, 'NO_TARGET', `the spec gives no amount off for ${region}`);
        continue;
      }
      const off = ruleAmount(amount, 'amount off');
      if (off === undefined) continue;
      target = normalizeDecimal(subtractDecimal(baseAmount, off));
    } else {
      // free is refused before this point
      skip(region, 'NO_TARGET', `${pricing.type} pricing can't price ${region}`);
      continue;
    }
    row.target = target;

    // PRI-190: below Play's minimum -> raised to it; above the maximum -> unchanged, warned
    const range = checkPlayPriceRange(region, currency, target);
    let minimum: Decimal | undefined;
    if (range.status !== 'unchecked') minimum = normalizeDecimal(range.range.min);
    if (range.status === 'raised') {
      target = range.amount;
      warn('RAISED_TO_STORE_MINIMUM', range.message);
    } else if (range.status === 'aboveMaximum') {
      warn('ABOVE_STORE_MAXIMUM', range.message);
    }

    // The offer must take something off: not below the base -> one minor unit under it, at least the minimum
    if (compareDecimal(target, baseAmount) >= 0) {
      const below = normalizeDecimal(subtractDecimal(baseAmount, minorUnit(currency)));
      if (compareDecimal(below, '0') > 0 && (minimum === undefined || compareDecimal(below, minimum) >= 0)) {
        warn('NOT_BELOW_CURRENT', `the offer price ${currency} ${target} is not below the price ${currency} ${baseAmount}; used ${currency} ${below}`);
        target = below;
      } else {
        warn('NOT_BELOW_CURRENT', `no offer price fits between Google Play's minimum and the price ${currency} ${baseAmount}; offered at the purchase option's price (no discount)`);
        out.regions[region] = { availability: 'AVAILABLE', price: { type: 'noOverride' } };
        row.offerPrice = baseAmount;
        out.rows.push(row);
        continue;
      }
    }
    if (compareDecimal(target, '0') <= 0) {
      skip(region, 'INVALID_TARGET', `the discount takes the whole price ${currency} ${baseAmount}; one-time product offers can't be free`);
      continue;
    }
    const discount = normalizeDecimal(subtractDecimal(baseAmount, target));
    out.regions[region] = { availability: 'AVAILABLE', price: { type: 'absoluteDiscount', currency, amount: discount } };
    row.offerPrice = target;
    row.discount = discount;
    out.rows.push(row);
  }
  return out;
}

// ---------------------------------------------------------------------------
// App Store: snapped prices per territory

function deriveApple(input: InAppOfferPlanInput): Derived & { prices: Record<string, OfferTerritoryPrice> } {
  const { spec, base, product } = input;
  const ladders = input.ladders ?? {};
  const out: Derived & { prices: Record<string, OfferTerritoryPrice> } = { rows: [], skipped: [], warnings: [], prices: {} };
  const skip = (territory: string, reason: PlanSkip['reason'], detail: string) => out.skipped.push({ product, territory, offerKey: spec.id, reason, detail });
  const territories = scope(spec, base);
  const pricing = spec.pricing;

  if (pricing.type === 'percentOfCurrent' || pricing.type === 'strategy') {
    // An in-app purchase price is one charge: the same derivation as a one-period offer on a one-period base
    const offer = { mode: 'PAY_UP_FRONT' as const, duration: 'P1M' as const };
    let derivation: { rows: OfferTargetDerivation['rows'] };
    if (pricing.type === 'percentOfCurrent') {
      derivation = deriveOfferPrices({ rule: { ...pricing, basis: 'perPeriod' }, offer, billingPeriod: 'P1M', base, ladders, territories });
    } else {
      const computed = strategyTargetsFor(input, territories, out, 'apple')!;
      const fromTargets = deriveOfferPricesFromTargets({ targets: computed.targets, snap: pricing.snap ?? 'nearest', offer, billingPeriod: 'P1M', base, ladders });
      out.strategy = strategyPreview(input, computed, fromTargets);
      derivation = fromTargets;
    }
    for (const r of derivation.rows) {
      const errors = r.flags.filter((f) => f.severity === 'error');
      const row: InAppOfferPreviewRow = {
        territory: r.territory,
        currency: r.currency,
        currentPrice: r.currentPrice,
        target: r.exactTarget,
        offerPrice: r.snappedPrice,
        ...(r.pricePointId ? { pricePointId: r.pricePointId } : {}),
        flags: r.flags.filter((f) => f.severity === 'warning').map((f) => f.code),
      };
      if (errors.length > 0 || !r.snappedPrice || !r.pricePointId) {
        const codes = errors.map((f) => f.code);
        const reason: PlanSkip['reason'] = codes.includes('CURRENT_PRICE_UNREADABLE')
          ? 'AMBIGUOUS_STATE'
          : codes.includes('CURRENCY_MISMATCH')
            ? 'CURRENCY_MISMATCH'
            : codes.includes('NO_PRICE_LADDER')
              ? 'UNRESOLVED_PRICE_POINT'
              : 'NOT_CONFIGURED';
        skip(r.territory, reason, errors.map((f) => f.message).join('; ') || `no price point for ${r.territory}`);
        continue;
      }
      for (const f of r.flags) if (f.severity === 'warning') out.warnings.push(`${r.territory}: ${f.message}`);
      out.prices[r.territory] = { currency: r.currency, amount: r.snappedPrice, pricePointId: r.pricePointId, ...(r.proceeds ? { proceeds: r.proceeds } : {}) };
      out.rows.push(row);
    }
    return out;
  }

  if (pricing.type !== 'fixed') {
    for (const t of territories) skip(t, 'NO_TARGET', `${pricing.type} pricing can't price an App Store offer code`);
    return out;
  }
  for (const territory of territories) {
    const amount = pricing.prices[territory];
    if (amount === undefined) {
      skip(territory, 'NO_TARGET', `the spec gives no price for ${territory}`);
      continue;
    }
    const state = base.territories[territory];
    if (state?.problems?.current) {
      skip(territory, 'AMBIGUOUS_STATE', `${territory} price can't be read: ${state.problems.current}`);
      continue;
    }
    if (!state?.current) {
      skip(territory, 'NOT_CONFIGURED', `${territory} has no price`);
      continue;
    }
    const ladder = ladders[territory];
    const currency = ladder?.currency ?? state.current.currency;
    const points = (ladder?.points ?? []).filter((p) => isDecimalString(p.customerPrice)).map((p) => ({ ...p, customerPrice: normalizeDecimal(p.customerPrice) }));
    if (points.length === 0) {
      skip(territory, 'UNRESOLVED_PRICE_POINT', `no price points for ${territory}`);
      continue;
    }
    const current = normalizeDecimal(state.current.amount);
    // Optional rounding (PRI-257) before the price-point match; absent or "none": the amount as given
    const rounded = roundOfferAmount(normalizeDecimal(amount), pricing.rounding, currency);
    const row: InAppOfferPreviewRow = { territory, currency, currentPrice: current, target: rounded, offerPrice: null, flags: [] };
    let snapped = snapToPricePoints(rounded, points, 'nearest')!;
    if (compareDecimal(snapped.point.customerPrice, rounded) !== 0) {
      row.flags.push('NEAREST_PRICE_POINT');
      out.warnings.push(`${territory}: ${currency} ${rounded} is not one of ${territory}'s price points; used the nearest, ${snapped.point.customerPrice}`);
    }
    if (currency === state.current.currency && compareDecimal(snapped.point.customerPrice, current) >= 0) {
      const lower = points.filter((p) => compareDecimal(p.customerPrice, current) < 0);
      const highest = lower.reduce<(typeof points)[number] | undefined>((best, p) => (!best || compareDecimal(p.customerPrice, best.customerPrice) > 0 ? p : best), undefined);
      row.flags.push('NOT_BELOW_CURRENT');
      if (highest) {
        out.warnings.push(`${territory}: ${currency} ${snapped.point.customerPrice} is not below the price ${current}; used ${highest.customerPrice}, the highest price point below it`);
        snapped = snapToPricePoints(highest.customerPrice, [highest], 'nearest')!;
      } else {
        out.warnings.push(`${territory}: ${currency} ${snapped.point.customerPrice} is not below the price ${current}, and no price point is; used it`);
      }
    }
    const point = snapped.point;
    if (!point.id) {
      skip(territory, 'UNRESOLVED_PRICE_POINT', `the price point for ${territory} has no ID`);
      continue;
    }
    row.offerPrice = point.customerPrice;
    row.pricePointId = point.id;
    out.prices[territory] = { currency, amount: point.customerPrice, pricePointId: point.id, ...(point.proceeds && isDecimalString(point.proceeds) ? { proceeds: normalizeDecimal(point.proceeds) } : {}) };
    out.rows.push(row);
  }
  return out;
}

// ---------------------------------------------------------------------------
// One offer

function findExisting(input: InAppOfferPlanInput): { offer?: StoreOffer; refusal?: { code: OfferRefusalCode; message: string } } {
  const productId = input.product.platform === 'apple' ? (input.product.type === 'inapp' ? input.product.id : undefined) : input.product.productId;
  const matches = input.existing.filter((o) => o.kind === input.spec.kind && o.key === input.spec.id && (!o.inApp || o.inApp.productId === productId));
  if (matches.length > 1) return { refusal: { code: 'AMBIGUOUS_OFFER', message: `${matches.length} offers have the key "${input.spec.id}"` } };
  const offer = matches[0];
  if (offer) {
    const problems = [...(offer.problems ?? []), ...Object.entries(offer.territoryProblems ?? {}).map(([t, p]) => `${t}: ${p}`)];
    if (problems.length > 0 || !offer.inApp) {
      return { offer, refusal: { code: 'OFFER_UNREADABLE', message: `The offer "${input.spec.id}" can't be read unambiguously (${problems.slice(0, 3).join('; ') || 'no offer details'})` } };
    }
  }
  return { offer };
}

interface PlannedOne {
  entry: InAppOfferPlanEntry;
  op?: Omit<InAppOfferOp, 'id'>;
  skipped: PlanSkip[];
}

function makeOp(input: InAppOfferPlanInput, kind: InAppOfferOp['kind'], before: InAppOfferState | null, after: InAppOfferState | null): Omit<InAppOfferOp, 'id'> {
  const play = input.spec.kind === PLAY_ONE_TIME_OFFER_KIND;
  const base: Omit<InAppOfferOp, 'id' | 'idempotencyKey'> = {
    kind,
    platform: play ? 'google' : 'apple',
    target: { product: input.product, offer: { kind: input.spec.kind, key: input.spec.id } },
    before,
    after,
    ...(play && (kind === 'createOffer' || kind === 'updateOffer') && input.regionsVersion ? { regionsVersion: input.regionsVersion } : {}),
    ...(input.spec.name ? { note: input.spec.name } : {}),
  };
  return { ...base, idempotencyKey: computeInAppOfferIdempotencyKey(base) };
}

function planPlayOne(input: InAppOfferPlanInput, entry: InAppOfferPlanEntry, now: string): PlannedOne {
  const spec = input.spec;
  const derived = derivePlay(input);
  entry.rows = derived.rows;
  entry.warnings.push(...derived.warnings);
  if (derived.strategy) entry.strategy = derived.strategy;
  const refuse = (code: OfferRefusalCode, message: string): PlannedOne => {
    entry.refusals.push({ code, message });
    entry.action = 'refused';
    return { entry, skipped: derived.skipped };
  };
  const found = findExisting(input);
  if (found.refusal) return refuse(found.refusal.code, found.refusal.message);
  const existing = found.offer?.inApp?.offer as PlayOneTimeOfferState | undefined;
  entry.before = existing ?? null;
  if (!input.regionsVersion) return refuse('MISSING_SETTINGS', 'No regions version to send (Play requires regionsVersion.version)');
  if (Object.keys(derived.regions).length === 0 && !existing) return refuse('NO_PRICES', 'No region could be priced');

  const settings = spec.play ?? {};
  const desired = settings.state ?? 'ACTIVE';
  const tags = settings.tags ? [...settings.tags].sort() : (existing?.tags ?? []);
  if (existing && settings.tags && !settings.allowTagRemoval) {
    const removed = existing.tags.filter((t) => !tags.includes(t));
    if (removed.length) return refuse('TAG_REMOVAL', `The spec leaves out tag${removed.length > 1 ? 's' : ''} ${removed.join(', ')} the offer has; set play.allowTagRemoval to remove ${removed.length > 1 ? 'them' : 'it'}`);
  }
  const pick = <K extends 'startTime' | 'endTime'>(field: K): string | undefined => (settings[field] === undefined ? existing?.[field] : (settings[field] ?? undefined));
  const startTime = pick('startTime');
  const endTime = pick('endTime');
  const limit = settings.redemptionLimit === undefined ? existing?.redemptionLimit : (settings.redemptionLimit ?? undefined);
  if (startTime && endTime && Date.parse(endTime) <= Date.parse(startTime)) return refuse('INVALID_SCHEDULE', `The end time ${endTime} is not after the start time ${startTime}`);
  if (settings.endTime && Date.parse(settings.endTime) <= Date.parse(now)) return refuse('INVALID_SCHEDULE', `The end time ${settings.endTime} has already passed`);

  // Regions are never removed: the offer's other regions keep their config
  // and a re-priced region keeps its availability (never forced back on); AVAILABLE only for added regions
  const repriced = Object.fromEntries(
    Object.entries(derived.regions).map(([r, c]) => [r, existing?.regions[r] ? { ...c, availability: existing.regions[r].availability } : c])
  );
  const merged = { ...(existing?.regions ?? {}), ...repriced };
  const regions = Object.fromEntries(Object.keys(merged).sort().map((r) => [r, merged[r]]));
  const stale = Object.entries(existing?.regions ?? {})
    .filter(([r, c]) => !derived.regions[r] && c.price.type === 'absoluteDiscount' && input.base.territories[r]?.currency && input.base.territories[r]!.currency !== c.price.currency)
    .map(([r]) => r);
  if (stale.length) return refuse('REGION_CURRENCY_CHANGED', `The offer keeps ${stale.join(', ')} at an amount off in a currency Play no longer bills ${stale.length > 1 ? 'them' : 'it'} in; include ${stale.length > 1 ? 'them' : 'it'} in the spec's territories`);

  const after: PlayOneTimeOfferState = {
    kind: PLAY_ONE_TIME_OFFER_KIND,
    key: spec.id,
    state: existing ? existing.state : desired,
    ...(startTime ? { startTime } : {}),
    ...(endTime ? { endTime } : {}),
    ...(limit !== undefined ? { redemptionLimit: limit } : {}),
    tags,
    regions,
  };
  if (!existing) {
    entry.action = 'create';
    entry.after = after;
    return { entry, op: makeOp(input, 'createOffer', null, after), skipped: derived.skipped };
  }
  if (!sameInAppOfferContent(existing, after)) {
    if (existing.state !== desired) entry.warnings.push(`The offer is ${existing.state}; the plan changes it and leaves it ${existing.state} (use offer ${desired === 'ACTIVE' ? 'activate' : 'deactivate'} afterwards)`);
    entry.action = 'update';
    entry.after = after;
    return { entry, op: makeOp(input, 'updateOffer', existing, after), skipped: derived.skipped };
  }
  if (existing.state !== desired && desired === 'ACTIVE') {
    const activated = { ...existing, state: 'ACTIVE' as const };
    entry.action = 'activate';
    entry.after = activated;
    return { entry, op: makeOp(input, 'activateOffer', existing, activated), skipped: derived.skipped };
  }
  if (existing.state !== desired) entry.warnings.push(`The offer is ${existing.state}; a plan never returns an offer to DRAFT (use offer deactivate to stop it)`);
  entry.action = 'none';
  entry.after = existing;
  return { entry, skipped: [...derived.skipped, ...Object.keys(derived.regions).map((territory) => ({ product: input.product, territory, offerKey: spec.id, reason: 'ALREADY_AT_TARGET' as const }))] };
}

function planAppleOne(input: InAppOfferPlanInput, entry: InAppOfferPlanEntry): PlannedOne {
  const spec = input.spec;
  const derived = deriveApple(input);
  entry.rows = derived.rows;
  entry.warnings.push(...derived.warnings);
  if (derived.strategy) entry.strategy = derived.strategy;
  const refuse = (code: OfferRefusalCode, message: string): PlannedOne => {
    entry.refusals.push({ code, message });
    entry.action = 'refused';
    return { entry, skipped: derived.skipped };
  };
  const found = findExisting(input);
  if (found.refusal) return refuse(found.refusal.code, found.refusal.message);
  const existing = found.offer?.inApp?.offer as AppleIapOfferCodeState | undefined;
  entry.before = existing ?? null;
  if (Object.keys(derived.prices).length === 0) return refuse('NO_PRICES', 'No territory could be priced');
  const after: AppleIapOfferCodeState = {
    kind: APPLE_IAP_OFFER_CODE_KIND,
    key: spec.id,
    eligibilities: [...new Set(spec.apple?.eligibilities ?? [])].sort(),
    active: true,
    prices: derived.prices,
  };
  if (!existing) {
    entry.action = 'create';
    entry.after = after;
    return { entry, op: makeOp(input, 'createOffer', null, after), skipped: derived.skipped };
  }
  if (!sameInAppOfferContent(existing, after)) {
    return refuse('PRICES_IMMUTABLE', `Apple can't change an offer code's prices or eligibility; create one with another name and deactivate "${spec.id}"`);
  }
  if (!existing.active) {
    entry.action = 'activate';
    entry.after = { ...existing, active: true };
    return { entry, op: makeOp(input, 'activateOffer', existing, entry.after), skipped: derived.skipped };
  }
  entry.action = 'none';
  entry.after = existing;
  return { entry, skipped: [...derived.skipped, ...Object.keys(derived.prices).map((territory) => ({ product: input.product, territory, offerKey: spec.id, reason: 'ALREADY_AT_TARGET' as const }))] };
}

/** Plan the in-app offers of an offer plan spec (pure). `now` (RFC 3339) judges end times. */
export function planInAppOfferChanges(inputs: InAppOfferPlanInput[], options: { now?: string } = {}): InAppOfferPlanPart {
  const now = options.now ?? new Date().toISOString();
  const part: InAppOfferPlanPart = { ops: [], entries: [], skipped: [], warnings: [] };
  const keys = new Set<string>();
  for (const input of inputs) {
    const entry: InAppOfferPlanEntry = {
      product: input.product,
      kind: input.spec.kind,
      specId: input.spec.id,
      key: input.spec.id,
      ...(input.spec.name ? { name: input.spec.name } : {}),
      action: 'none',
      before: null,
      after: null,
      rows: [],
      refusals: [],
      warnings: [],
    };
    const problems = inAppOfferSpecProblems(input.spec);
    let result: PlannedOne;
    if (problems.length) {
      entry.action = 'refused';
      entry.refusals.push(...problems.map((message) => ({ code: 'UNSUPPORTED_PRICING' as const, message })));
      result = { entry, skipped: [] };
    } else {
      result = input.spec.kind === PLAY_ONE_TIME_OFFER_KIND ? planPlayOne(input, entry, now) : planAppleOne(input, entry);
    }
    const target = `${productKey(input.product)}|${input.spec.kind}|${input.spec.id}`;
    if (keys.has(target)) {
      entry.refusals.push({ code: 'AMBIGUOUS_OFFER', message: `Another offer in this plan already targets "${input.spec.id}" on this product` });
      entry.action = 'refused';
      delete result.op;
    }
    keys.add(target);
    if (result.op) {
      for (const message of entry.warnings) part.warnings.push({ index: part.ops.length, message });
      part.ops.push(result.op);
    }
    part.entries.push(entry);
    part.skipped.push(...result.skipped);
  }
  return part;
}

/**
 * Add the in-app offers to an offer plan (subscription offers planned by
 * planOfferChanges / planPlayOfferChanges, possibly with no ops): their ops
 * are numbered after the plan's own, and the hash is recomputed.
 */
export function withInAppOffers(plan: OfferPlan, part: InAppOfferPlanPart): OfferPlan {
  if (part.entries.length === 0) return plan;
  const offset = plan.changeSet.ops.length;
  const opId = (i: number) => `op-${String(offset + i + 1).padStart(4, '0')}`;
  const numbered = part.ops.map((op, i) => ({ id: opId(i), ...op }) as InAppOfferOp);
  let n = 0;
  for (const entry of part.entries) if (entry.action !== 'none' && entry.action !== 'refused') entry.opId = opId(n++);
  const skipped = [...(plan.changeSet.skipped ?? []), ...part.skipped];
  const warnings = [...(plan.changeSet.warnings ?? []), ...part.warnings.map((w) => ({ opId: opId(w.index), message: w.message }))];
  const { skipped: _s, warnings: _w, ...rest } = plan.changeSet;
  const changeSet: ChangeSet = {
    ...rest,
    ops: [...plan.changeSet.ops, ...numbered],
    ...(skipped.length > 0 ? { skipped } : {}),
    ...(warnings.length > 0 ? { warnings } : {}),
  };
  const problems = checkChangeSetRules(changeSet);
  if (problems.length > 0) throw new ChangeSetValidationError(problems);
  return { ...plan, changeSet, hash: changeSetHash(changeSet), inAppEntries: part.entries };
}

// ---------------------------------------------------------------------------
// Lifecycle: activate, deactivate or delete one existing offer

export class InAppOfferLifecycleError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InAppOfferLifecycleError';
  }
}

export interface InAppOfferLifecycleInput {
  app: AppRef;
  product: ProductRef;
  kind: InAppOfferKind;
  key: string;
  action: 'activate' | 'deactivate' | 'delete';
  /** The product's offers as read now */
  existing: StoreOffer[];
  /** Play delete: recorded so an undo can re-create the draft */
  regionsVersion?: string;
  id?: string;
  createdAt?: string;
}

/**
 * One lifecycle op on an existing offer, as a plan. App Store offer codes:
 * activate / deactivate (Apple has no DELETE). Play one-time product offers:
 * activate a DRAFT or INACTIVE offer, deactivate an ACTIVE one, delete a
 * DRAFT (apply needs --force-delete). Already there: a plan with no ops.
 */
export function planInAppOfferLifecycle(input: InAppOfferLifecycleInput, makePlan: (createdAt?: string) => OfferPlan): OfferPlan {
  const label = `${input.kind === PLAY_ONE_TIME_OFFER_KIND ? 'one-time product offer' : 'in-app purchase offer code'} "${input.key}"`;
  const productId = input.product.platform === 'apple' ? (input.product.type === 'inapp' ? input.product.id : '') : input.product.productId;
  const matches = input.existing.filter((o) => o.kind === input.kind && (o.key === input.key || o.storeId === input.key) && (!o.inApp || o.inApp.productId === productId));
  if (matches.length === 0) throw new InAppOfferLifecycleError(`No ${label} on this product`);
  if (matches.length > 1) throw new InAppOfferLifecycleError(`${matches.length} offers match "${input.key}"`);
  const offer = matches[0];
  const problems = [...(offer.problems ?? []), ...Object.entries(offer.territoryProblems ?? {}).map(([t, p]) => `${t}: ${p}`)];
  if (problems.length > 0 || !offer.inApp) throw new InAppOfferLifecycleError(`The ${label} can't be read unambiguously (${problems.slice(0, 3).join('; ') || 'no offer details'}); nothing planned`);
  const before = offer.inApp.offer;
  const spec: InAppOfferSpec = { id: before.key, kind: input.kind, product: productId, pricing: { type: 'fixed', prices: {} }, territories: 'all' };
  const planInput: InAppOfferPlanInput = { spec, product: input.product, base: { product: input.product, capturedAt: input.createdAt ?? new Date().toISOString(), territories: {} }, existing: input.existing, ...(input.regionsVersion ? { regionsVersion: input.regionsVersion } : {}) };
  const entry: InAppOfferPlanEntry = { product: input.product, kind: input.kind, specId: before.key, key: before.key, action: 'none', before, after: before, rows: [], refusals: [], warnings: [] };
  const part: InAppOfferPlanPart = { ops: [], entries: [entry], skipped: [], warnings: [] };
  const push = (kind: InAppOfferOp['kind'], after: InAppOfferState | null) => {
    entry.action = kind === 'activateOffer' ? 'activate' : 'update';
    entry.after = after;
    part.ops.push(makeOp(planInput, kind, before, after));
  };

  if (before.kind === APPLE_IAP_OFFER_CODE_KIND) {
    if (input.action === 'delete') throw new InAppOfferLifecycleError("App Store Connect's API can't delete an in-app purchase offer code; deactivate it instead");
    const active = input.action === 'activate';
    if (before.active !== active) push(active ? 'activateOffer' : 'deactivateOffer', { ...before, active });
  } else {
    if (input.action === 'activate' && before.state !== 'ACTIVE') push('activateOffer', { ...before, state: 'ACTIVE' });
    if (input.action === 'deactivate') {
      if (before.state === 'DRAFT') throw new InAppOfferLifecycleError(`The ${label} is a draft; Play deactivates active offers only (delete the draft instead)`);
      if (before.state === 'ACTIVE') push('deactivateOffer', { ...before, state: 'INACTIVE' });
    }
    if (input.action === 'delete') {
      if (before.state !== 'DRAFT') throw new InAppOfferLifecycleError(`The ${label} is ${before.state}; Play deletes drafts only (deactivate it instead)`);
      push('deleteOffer', null);
    }
  }
  if (part.ops.length > 0 && input.action === 'delete') entry.warnings.push('Deleting an offer is permanent; apply needs --force-delete');
  return withInAppOffers(makePlan(input.createdAt), part);
}
