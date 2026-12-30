// Google Play offer plans: an OfferSpec (kind play.offer) plus what Play holds
// now -> a ChangeSet of Play offer ops and a per-region preview (base price,
// offer price, discount), with each offer's eligibility, phases and tags.
// Pure: the Play adapter reads the base plan, its offers and Play's own
// prices for percent-of-current targets, and passes them in.
//
// Pricing types on Play:
//   play.relativeDiscount - Play's native "X% off": the offer follows the base
//                           price by itself, so it never needs a sync
//   play.absoluteDiscount - a fixed amount off the base price, per region
//   fixed                 - a fixed offer price per region
//   percentOfCurrent      - X% of each region's own base price, made a valid
//                           Play price with Play's price conversion
//                           (convertRegionPrices); written as a fixed price
//   free                  - free trial

import {
  CHANGESET_KIND,
  CHANGESET_SCHEMA_VERSION,
  changeSetHash,
  checkChangeSetRules,
  ChangeSetValidationError,
  type ChangeSet,
  type PlanSkip,
} from './changeset';
import {
  compareDecimal,
  divideDecimal,
  isDecimalString,
  multiplyDecimal,
  normalizeDecimal,
  roundDecimal,
  subtractDecimal,
  type Decimal,
} from './decimal';
import { productKey, type AppRef, type ProductPriceState, type ProductRef, type TerritoryPriceState } from './model';
import { DEFAULT_OFFER_DEVIATION_THRESHOLD, MAX_PERCENT_SCALE } from './offer-derivation';
import type { OfferPlan, OfferPlanEntry, OfferRefusalCode } from './offer-plan';
import type { OfferPricingRule, OfferSpec, PercentOfCurrentRule, StoreOffer } from './offers';
import {
  changedPlayOfferFields,
  changedPlayRegions,
  computePlayOfferIdempotencyKey,
  describePlayPhase,
  describePlayTargeting,
  MAX_PLAY_OFFER_TAGS,
  PLAY_OFFER_TAG_PATTERN,
  playDurationRatio,
  trimPercent,
  samePlayOfferContent,
  samePlayOfferWindow,
  playOfferWindowChanges,
  samePlayPhaseTerms,
  sameTargeting,
  storeOfferProblems,
  type PlayOfferOp,
  type PlayOfferOpKind,
  type PlayOfferState,
  type PlayPhaseRegionPrice,
  type PlayTargeting,
} from './play-offers';
import {
  BUILT_IN_CONVERSION_RATES,
  convertAmount,
  describeConversion,
  describeCurrencyChange,
  territoryCurrencyChange,
  type ConversionRates,
  type CurrencyChange,
  type CurrencyConversion,
} from './currency-change';
import { currencyScale, roundOfferAmount } from './rounding';
import { describeStrategyOffer, strategyOfferTargets, type StrategyOfferTargets } from './offer-strategy';
import type { StoreExchangeRates } from './strategies';
import { ABOVE_STORE_MAXIMUM, checkPlayPriceRange, RAISED_TO_STORE_MINIMUM } from './play-price-ranges';
import { deviationRatio } from './snap';

// ---------------------------------------------------------------------------
// Derivation: one phase's price in every region

export type PlayFlagCode =
  | 'NO_CURRENT_PRICE'
  | 'CURRENCY_MISMATCH'
  | 'CURRENCY_CONVERTED'
  | 'NO_PLAY_PRICE'
  | 'NOT_BELOW_CURRENT'
  | 'DISCOUNT_TOO_LARGE'
  | 'NO_AMOUNT'
  | 'SPAN_NOT_COMPARABLE'
  | 'INVALID_AMOUNT'
  | 'DEVIATION_ABOVE_THRESHOLD'
  /** strategy pricing: the strategy gave no price for the region (no currency, no rate in any source) */
  | 'NO_STRATEGY_PRICE'
  /** strategy pricing: the strategy's own note (suspect or stale index figure, PPP fill, rate source) */
  | 'STRATEGY_NOTE'
  | typeof RAISED_TO_STORE_MINIMUM
  | typeof ABOVE_STORE_MAXIMUM;

export interface PlayFlag {
  code: PlayFlagCode;
  severity: 'error' | 'warning';
  message: string;
}

/** One preview row: a region's base price, the offer's price and the discount */
export interface PlayPreviewRow {
  region: string;
  currency: string;
  /** The region's base plan price (per billing period) */
  basePrice: Decimal | null;
  /** The base price over one recurrence of the phase (base x phase duration / billing period); null when weeks meet months */
  proratedBase: Decimal | null;
  /** What the plan writes for this region */
  config: PlayPhaseRegionPrice | null;
  /** What a customer pays per recurrence. Play works discounts out itself, so for them this is an estimate. */
  offerPrice: Decimal | null;
  estimated: boolean;
  /** proratedBase - offerPrice */
  discount: Decimal | null;
  /** discount / proratedBase, in percent, 2 decimals */
  discountPercent: Decimal | null;
  /** percentOfCurrent: the unsnapped target and how far Play's price is from it */
  exactTarget?: Decimal;
  /** percentOfCurrent with a rounding other than "none": the rounded target Play was asked to price (deviation is measured against it) */
  roundedTarget?: Decimal;
  deviation?: Decimal;
  deviationRatio?: Decimal;
  /** Whether the base plan is open to new subscribers here (the offer follows it) */
  newSubscriberAvailability: boolean;
  /** Edits of a multi-phase offer: the 1-based phase the row prices */
  phase?: number;
  flags: PlayFlag[];
  ok: boolean;
}

/** Pricing a Play phase can follow: the spec's pricing (minus free) or a rules-file rule */
export type PlayPhasePricing =
  | (Omit<PercentOfCurrentRule, 'basis'> & { basis?: PercentOfCurrentRule['basis'] })
  | Exclude<OfferPricingRule, PercentOfCurrentRule>;

export interface PlayDerivationInput {
  pricing: PlayPhasePricing;
  phase: { duration: string; recurrenceCount: number };
  /** The base plan's billing period (ISO 8601) */
  billingPeriod: string;
  base: ProductPriceState;
  /** 'all' = every region of the base plan (fixed / absolute: every region the rule lists) */
  territories: 'all' | string[];
  /** percentOfCurrent: Play's price for each region's exact target (convertRegionPrices), and regions it couldn't price */
  snapped?: { resolved: Record<string, { currency: string; amount: Decimal }>; unresolved: Record<string, string> };
  deviationThreshold?: Decimal;
  /**
   * Rates for a region Play moved to a new billing currency (best first).
   * Default: the built-in fallback rates (offer plans are made offline).
   */
  conversionRates?: ConversionRates[];
  /** strategy pricing: the plan's createdAt (PPP staleness policy) */
  now?: Date;
  /** strategy pricing: Play's own conversion, for currencies no offline rate covers */
  storeRates?: StoreExchangeRates;
}

const TARGET_SCALE = 6;

/** strategy pricing: the unsnapped targets for the derivation's regions (pure; the same in the adapter and the plan) */
export function playStrategyTargets(input: Pick<PlayDerivationInput, 'pricing' | 'base' | 'territories' | 'now' | 'storeRates'>): StrategyOfferTargets | undefined {
  if (input.pricing.type !== 'strategy') return undefined;
  return strategyOfferTargets(input.pricing, input.base, {
    territories: playDerivationRegions(input),
    ...(input.now ? { now: input.now } : {}),
    ...(input.storeRates ? { storeRates: input.storeRates } : {}),
  });
}

/**
 * A region Play moved to a new billing currency whose base plan still has its
 * old-currency price, with that price converted into the new currency so an
 * offer can be priced there. Undefined when the region didn't move;
 * `conversion` is absent when no rate table has both currencies (never a
 * rate of 1).
 */
function movedBase(state: TerritoryPriceState | undefined, rates: ConversionRates[] | undefined): { moved: CurrencyChange; conversion?: CurrencyConversion } | undefined {
  const moved = territoryCurrencyChange(state);
  if (!moved) return undefined;
  const conversion = convertAmount(moved.current.amount, moved.from, moved.to, rates ?? [BUILT_IN_CONVERSION_RATES]);
  return { moved, ...(conversion ? { conversion } : {}) };
}

/** At most the currency's fraction digits (2, or 0 for JPY, KRW, ...) */
function fitsCurrency(amount: Decimal, scale: number): boolean {
  return isDecimalString(amount) && (normalizeDecimal(amount).split('.')[1]?.length ?? 0) <= scale;
}

function flag(code: PlayFlagCode, severity: PlayFlag['severity'], message: string): PlayFlag {
  return { code, severity, message };
}

/**
 * A phase price this plan decides (a fixed price or a percent-of-current
 * result), fitted to Google Play's published range for the region (board
 * decision on PRI-190, the base-price rule) and kept below the base price over
 * the phase (`belowBase`, PRI-227). Below the minimum it is raised to it, with
 * a warning, before the base check. Above the maximum it stays, and the
 * warning is judged on the price `belowBase` settles on, so a price lowered
 * under a base within the range carries no stale above-maximum warning
 * (PRI-244). Another currency or a region without a range: unchanged, no
 * range flag. `describe(asked, raised)` names the price for the not-below
 * warning: the amount asked for, and the minimum it was raised to if it was.
 */
function fitPhasePrice(row: PlayPreviewRow, amount: Decimal, scale: number, describe: (asked: Decimal, raised?: Decimal) => string): { fitted: Decimal; price: Decimal } {
  const range = checkPlayPriceRange(row.region, row.currency, amount);
  let fitted = amount;
  if (range.status === 'raised') {
    row.flags.push(flag(range.code, 'warning', range.message.slice(`${row.region}: `.length)));
    fitted = range.amount;
  }
  const price = belowBase(row, fitted, scale, describe(amount, fitted === amount ? undefined : fitted));
  const written = checkPlayPriceRange(row.region, row.currency, price);
  if (written.status === 'aboveMaximum') row.flags.push(flag(written.code, 'warning', written.message.slice(`${row.region}: `.length)));
  return { fitted, price };
}

/**
 * A fixed or percent-of-current phase price must be below the base price over
 * the phase. When `price` isn't, the region takes the highest Play price below
 * it: one minor unit under the prorated base (rounded down), if that is above
 * zero and not under Google Play's minimum there. When there is none, `price`
 * stays. Either way the row gets a warning and the region is priced, never
 * skipped (board decision, PRI-227, following PRI-206 for the App Store).
 * `what` names the price for the warning.
 */
function belowBase(row: PlayPreviewRow, price: Decimal, scale: number, what: string): Decimal {
  if (row.proratedBase === null || compareDecimal(price, row.proratedBase) < 0) return price;
  const currency = row.currency;
  const text = `${what} is not below the base price over the phase (${normalizeDecimal(row.proratedBase)} ${currency})`;
  let below = roundDecimal(row.proratedBase, scale, 'floor');
  if (compareDecimal(below, row.proratedBase) >= 0) below = subtractDecimal(below, scale === 0 ? '1' : `0.${'0'.repeat(scale - 1)}1`);
  const range = checkPlayPriceRange(row.region, currency, below);
  if (compareDecimal(below, '0') > 0 && range.status !== 'raised') {
    below = normalizeDecimal(below);
    row.flags.push(flag('NOT_BELOW_CURRENT', 'warning', `${text}; used ${below} ${currency}, the highest Play price below it`));
    return below;
  }
  const minimum = range.status === 'raised' ? ` (Google Play's minimum there is ${currency} ${range.amount})` : '';
  row.flags.push(flag('NOT_BELOW_CURRENT', 'warning', `${text}, and no Play price is${minimum}; used ${price} ${currency}, which Play may refuse`));
  return price;
}

/** Regions a derivation covers */
export function playDerivationRegions(input: Pick<PlayDerivationInput, 'pricing' | 'base' | 'territories'>): string[] {
  if (input.territories !== 'all') return [...new Set(input.territories)].sort();
  if (input.pricing.type === 'fixed') return Object.keys(input.pricing.prices).sort();
  if (input.pricing.type === 'play.absoluteDiscount') return Object.keys(input.pricing.amounts).sort();
  return Object.keys(input.base.territories).sort();
}

/** The basis Play phases default to: a phase price covers one recurrence, so it's prorated over the phase */
export function playRuleBasis(pricing: PlayPhasePricing): PercentOfCurrentRule['basis'] {
  return pricing.type === 'percentOfCurrent' ? pricing.basis ?? 'totalOverDuration' : 'totalOverDuration';
}

/**
 * percentOfCurrent: each region's exact target (base x percent x phase
 * duration / billing period by default), in the region's own currency, for
 * the adapter to turn into a Play price. Regions without a base price are
 * left out (the derivation flags them).
 */
export function playPercentTargets(input: Pick<PlayDerivationInput, 'pricing' | 'phase' | 'billingPeriod' | 'base' | 'territories' | 'conversionRates' | 'now' | 'storeRates'>): Record<string, { currency: string; amount: Decimal }> {
  const pricing = input.pricing;
  if (pricing.type === 'strategy') return playStrategyTargets(input)?.targets ?? {};
  if (pricing.type !== 'percentOfCurrent') return {};
  const factor = percentFactor(pricing, input.phase.duration, input.billingPeriod);
  if (!factor) return {};
  const out: Record<string, { currency: string; amount: Decimal }> = {};
  for (const region of playDerivationRegions(input)) {
    const current = input.base.territories[region]?.current;
    if (!current || input.base.territories[region]?.problems?.current) continue;
    // Billed in a new currency now: the target comes from the base price converted into it (no rate: none; the derivation says why)
    const moved = movedBase(input.base.territories[region], input.conversionRates);
    if (moved && !moved.conversion) continue;
    const base = moved?.conversion ? { currency: moved.moved.to, amount: moved.conversion.converted } : current;
    const exact = exactTarget(base.amount, factor);
    // Optional rounding (PRI-257): Play prices the rounded target; absent or "none": as before
    out[region] = { currency: base.currency, amount: pricing.rounding && pricing.rounding !== 'none' ? roundOfferAmount(exact, pricing.rounding, base.currency) : roundDecimal(exact, currencyScale(base.currency) + 2) };
  }
  return out;
}

interface Factor {
  percent: Decimal;
  numerator: number;
  denominator: number;
}

function percentFactor(pricing: Extract<PlayPhasePricing, { type: 'percentOfCurrent' }>, duration: string, billingPeriod: string): Factor | undefined {
  if (!isDecimalString(pricing.percent)) return undefined;
  const percent = normalizeDecimal(pricing.percent);
  if (compareDecimal(percent, '0') <= 0 || compareDecimal(percent, '100') >= 0 || (percent.split('.')[1]?.length ?? 0) > MAX_PERCENT_SCALE) return undefined;
  if (playRuleBasis(pricing) === 'perPeriod') return { percent, numerator: 1, denominator: 1 };
  const ratio = playDurationRatio(duration, billingPeriod);
  return ratio ? { percent, ...ratio } : undefined;
}

function exactTarget(current: Decimal, f: Factor): Decimal {
  return divideDecimal(multiplyDecimal(multiplyDecimal(current, f.percent), String(f.numerator)), String(100 * f.denominator), TARGET_SCALE);
}

/** Why a percentOfCurrent rule can't price this phase at all; undefined when it can */
export function playPricingProblem(pricing: PlayPhasePricing, phase: { duration: string }, billingPeriod: string): string | undefined {
  if (pricing.type === 'percentOfCurrent') {
    if (!isDecimalString(pricing.percent) || compareDecimal(pricing.percent, '0') <= 0 || compareDecimal(pricing.percent, '100') >= 0) {
      return `percent must be above 0 and below 100 (got ${JSON.stringify(pricing.percent)})`;
    }
    if (!percentFactor(pricing, phase.duration, billingPeriod)) {
      return `A ${phase.duration} phase on a ${billingPeriod} base plan has no exact duration ratio (weeks and months don't convert); use basis perPeriod`;
    }
  }
  if (pricing.type === 'play.relativeDiscount' && (!isDecimalString(pricing.fraction) || compareDecimal(pricing.fraction, '0') <= 0 || compareDecimal(pricing.fraction, '1') >= 0)) {
    return 'play.relativeDiscount fraction must be above 0 and below 1 ("0.5" = 50% off)';
  }
  return undefined;
}

/**
 * Each region's price for one phase under `pricing`. Rows that can't be
 * priced carry error flags and no config. The only conversion between
 * currencies is for a region Play moved to a new billing currency (below,
 * CURRENCY_CONVERTED warnings naming both currencies and the rate).
 */
export function derivePlayPhasePrices(input: PlayDerivationInput): PlayPreviewRow[] {
  const { pricing, base } = input;
  const threshold = normalizeDecimal(input.deviationThreshold ?? DEFAULT_OFFER_DEVIATION_THRESHOLD);
  const ratio = playDurationRatio(input.phase.duration, input.billingPeriod);
  const factor = pricing.type === 'percentOfCurrent' ? percentFactor(pricing, input.phase.duration, input.billingPeriod) : undefined;
  const strategy = playStrategyTargets(input);

  return playDerivationRegions(input).map((region): PlayPreviewRow => {
    const state = base.territories[region];
    const row: PlayPreviewRow = {
      region,
      currency: state?.currency ?? '',
      basePrice: null,
      proratedBase: null,
      config: null,
      offerPrice: null,
      estimated: false,
      discount: null,
      discountPercent: null,
      newSubscriberAvailability: state?.availability !== 'NO_NEW_SUBSCRIBERS',
      flags: [],
      ok: false,
    };
    if (!state?.current || state.problems?.current) {
      row.flags.push(flag('NO_CURRENT_PRICE', 'error', state?.problems?.current ? `${region} base price can't be read: ${state.problems.current}` : `${region} has no base price, so the base plan isn't sold there`));
      return row;
    }
    let current = normalizeDecimal(state.current.amount);
    let currency = state.current.currency;
    // The store moved the region to a new billing currency and the base plan
    // still has its old-currency price (Play refuses that currency at the
    // current regions version). An offer with an amount (percentOfCurrent,
    // fixed, amount off) is priced in the new currency from the base price
    // converted at the rates given (default: the built-in fallback rates).
    // A rule's fixed price or amount off for such a region was written
    // against the old base price, so it is read in the old currency and
    // converted with the same rates, rounded to the new currency's minor
    // unit. Relative discounts and free trials carry no amount: they follow
    // the base plan by themselves and only get a warning.
    const moved = movedBase(state, input.conversionRates);
    const hasAmount = pricing.type !== 'free' && pricing.type !== 'play.relativeDiscount';
    if (moved && hasAmount && !moved.conversion) {
      row.currency = moved.moved.to;
      row.basePrice = current;
      row.flags.push(
        flag(
          'CURRENCY_MISMATCH',
          'error',
          `${describeCurrencyChange(moved.moved)}. No exchange rate from ${moved.moved.from} to ${moved.moved.to}, so the offer can't be priced here: re-price the base plan in ${moved.moved.to} first (pricingkit plan with a ${moved.moved.to} target for ${region}), then plan the offer again`
        )
      );
      return row;
    }
    const conversion = hasAmount ? moved?.conversion : undefined;
    if (moved && conversion) {
      current = conversion.converted;
      currency = moved.moved.to;
      row.flags.push(
        flag(
          'CURRENCY_CONVERTED',
          'warning',
          `${describeCurrencyChange(moved.moved)}: ${describeConversion(conversion)} to price the offer in ${currency}. The base plan keeps its ${moved.moved.from} price; Play refuses other edits to the base plan until it has a ${currency} one (pricingkit plan)`
        )
      );
    } else if (moved) {
      row.flags.push(flag('CURRENCY_MISMATCH', 'warning', `${describeCurrencyChange(moved.moved)}. The base plan still has its ${moved.moved.from} price; Play refuses other edits to the base plan until it has a ${moved.moved.to} one (pricingkit plan)`));
    }
    const scale = currencyScale(currency);
    row.currency = currency;
    row.basePrice = conversion ? roundDecimal(current, scale + 2) : current;
    /**
     * A rule's fixed price or amount off for this region, in the offer's
     * currency: when the region moved, read in the old currency (checked
     * against its minor unit) and converted, rounded to the new one's.
     * Undefined (with an error flag) when it has too many decimals.
     */
    const ruleAmount = (amount: Decimal, what: string): Decimal | undefined => {
      const writtenIn = conversion && moved ? moved.moved.from : currency;
      const writtenScale = currencyScale(writtenIn);
      if (!fitsCurrency(amount, writtenScale)) {
        row.flags.push(flag('INVALID_AMOUNT', 'error', `${amount} ${writtenIn} has more decimals than ${writtenIn} allows (${writtenScale})`));
        return undefined;
      }
      if (!conversion || !moved) return normalizeDecimal(amount);
      const converted = convertAmount(amount, moved.moved.from, moved.moved.to, input.conversionRates ?? [BUILT_IN_CONVERSION_RATES]);
      if (!converted) return undefined; // unreachable: the same rates converted the base price
      const rounded = roundDecimal(converted.converted, scale);
      row.flags.push(flag('CURRENCY_CONVERTED', 'warning', `${region}: the rule's ${what} ${describeConversion(converted)}, rounded to ${currency} ${rounded}`));
      return rounded;
    };
    if (ratio) row.proratedBase = divideDecimal(multiplyDecimal(current, String(ratio.numerator)), String(ratio.denominator), TARGET_SCALE);
    else row.flags.push(flag('SPAN_NOT_COMPARABLE', 'warning', `A ${input.phase.duration} phase can't be compared with the ${input.billingPeriod} base price over the same time; the estimate is left out`));

    switch (pricing.type) {
      case 'free':
        row.config = { type: 'free' };
        row.offerPrice = '0';
        break;
      case 'play.relativeDiscount': {
        const fraction = normalizeDecimal(pricing.fraction);
        row.config = { type: 'relativeDiscount', fraction };
        if (row.proratedBase !== null) {
          // Play: "rounded to the nearest billable unit"
          row.offerPrice = roundDecimal(multiplyDecimal(row.proratedBase, subtractDecimal('1', fraction)), scale);
          row.estimated = true;
        }
        break;
      }
      case 'play.absoluteDiscount': {
        const written = pricing.amounts[region];
        if (written === undefined) {
          row.flags.push(flag('NO_AMOUNT', 'error', `The rule gives no amount off for ${region}`));
          return row;
        }
        const amount = ruleAmount(written, 'amount off');
        if (amount === undefined) return row;
        row.config = { type: 'absoluteDiscount', currency, amount };
        if (row.proratedBase !== null) {
          row.offerPrice = roundDecimal(subtractDecimal(row.proratedBase, amount), scale);
          row.estimated = true;
          if (compareDecimal(row.offerPrice, '0') <= 0) {
            row.flags.push(flag('DISCOUNT_TOO_LARGE', 'error', `${amount} ${currency} off is not below the base price over the phase (${roundDecimal(row.proratedBase, scale)} ${currency})`));
            break;
          }
          // Play works the price out itself, so a result below the region's minimum is raised by taking less off:
          // the largest amount (in the currency's units) that leaves at least the minimum
          const range = checkPlayPriceRange(region, currency, row.offerPrice);
          if (range.status === 'raised') {
            const off = roundDecimal(subtractDecimal(row.proratedBase, range.amount), scale, 'floor');
            if (compareDecimal(off, '0') <= 0) {
              row.flags.push(flag('NOT_BELOW_CURRENT', 'error', `Google Play's minimum of ${range.amount} ${currency} is not below the base price over the phase (${roundDecimal(row.proratedBase, scale)} ${currency}), so no amount off is possible`));
              break;
            }
            row.flags.push(
              flag(RAISED_TO_STORE_MINIMUM, 'warning', `${currency} ${row.offerPrice} (${amount} off) is below Google Play's minimum of ${currency} ${range.amount} there; ${currency} ${normalizeDecimal(off)} off instead of ${currency} ${normalizeDecimal(amount)}`)
            );
            row.config = { type: 'absoluteDiscount', currency, amount: normalizeDecimal(off) };
            row.offerPrice = roundDecimal(subtractDecimal(row.proratedBase, off), scale);
          } else if (range.status === 'aboveMaximum') {
            row.flags.push(flag(range.code, 'warning', range.message.slice(`${region}: `.length)));
          }
        }
        break;
      }
      case 'fixed': {
        const written = pricing.prices[region];
        if (written === undefined) {
          row.flags.push(flag('NO_AMOUNT', 'error', `The rule gives no price for ${region}`));
          return row;
        }
        const given = ruleAmount(written, 'price');
        if (given === undefined) return row;
        // Optional rounding (PRI-257) before the range check; absent or "none": the price as given
        const amount = roundOfferAmount(given, pricing.rounding, currency);
        const { price } = fitPhasePrice(row, amount, scale, (asked, raised) => `${asked} ${currency}${raised ? `, raised to Google Play's minimum ${raised} ${currency},` : ''}`);
        row.config = { type: 'price', currency, amount: price };
        row.offerPrice = price;
        break;
      }
      case 'percentOfCurrent':
      case 'strategy': {
        // The target Play is asked to price: percent of the base (optionally rounded), or the strategy's
        let target: Decimal;
        if (pricing.type === 'percentOfCurrent') {
          if (!factor) {
            row.flags.push(flag('SPAN_NOT_COMPARABLE', 'error', `The rule can't price a ${input.phase.duration} phase on a ${input.billingPeriod} base plan`));
            return row;
          }
          row.exactTarget = exactTarget(current, factor);
          target = row.exactTarget;
          if (pricing.rounding && pricing.rounding !== 'none') {
            row.roundedTarget = roundOfferAmount(row.exactTarget, pricing.rounding, currency);
            target = row.roundedTarget;
          }
        } else {
          const computed = strategy?.targets[region];
          if (!computed) {
            const why = strategy?.skipped.find((x) => x.territory === region)?.detail;
            row.flags.push(flag('NO_STRATEGY_PRICE', 'error', why ?? `The ${pricing.strategy} strategy gave no price for ${region}`));
            return row;
          }
          if (computed.currency !== currency) {
            row.flags.push(flag('CURRENCY_MISMATCH', 'error', `The ${pricing.strategy} strategy priced ${region} in ${computed.currency}, the base price is in ${currency}`));
            return row;
          }
          for (const note of strategy?.warnings ?? []) if (note.territory === region) row.flags.push(flag('STRATEGY_NOTE', 'warning', note.message));
          row.exactTarget = computed.amount;
          target = computed.amount;
        }
        const snapped = input.snapped?.resolved[region];
        if (!snapped) {
          row.flags.push(flag('NO_PLAY_PRICE', 'error', input.snapped?.unresolved[region] ?? `Play gave no price for ${target} ${currency}`));
          return row;
        }
        if (snapped.currency !== currency) {
          row.flags.push(flag('CURRENCY_MISMATCH', 'error', `Play priced ${region} in ${snapped.currency}, the base price is in ${currency}`));
          return row;
        }
        const played = normalizeDecimal(snapped.amount);
        const { fitted, price: amount } = fitPhasePrice(
          row,
          played,
          scale,
          (asked, raised) => `Play's price for the target ${target} ${currency}, ${asked},${raised ? ` raised to Google Play's minimum ${raised} ${currency},` : ''}`,
        );
        row.config = { type: 'price', currency, amount };
        row.offerPrice = amount;
        row.deviation = subtractDecimal(amount, target);
        row.deviationRatio = deviationRatio(target, amount);
        if (compareDecimal(row.deviationRatio, threshold) > 0) {
          // A warning only (board decision 2026-12-14, no skips): Play's price is written and the plan says how far it is from the rule
          row.flags.push(flag('DEVIATION_ABOVE_THRESHOLD', 'warning', `Play's price ${amount} is ${row.deviationRatio} away from the target ${target} (threshold ${threshold}); written as ${amount === played ? "Play's price" : amount === fitted ? "Google Play's minimum" : 'the highest Play price below the base price'}`));
        }
        break;
      }
    }

    if (row.offerPrice !== null && row.proratedBase !== null) {
      row.discount = roundDecimal(subtractDecimal(row.proratedBase, row.offerPrice), scale);
      row.discountPercent = compareDecimal(row.proratedBase, '0') > 0 ? divideDecimal(multiplyDecimal(row.discount, '100'), row.proratedBase, 2) : null;
    }
    row.ok = row.config !== null && !row.flags.some((f) => f.severity === 'error');
    return row;
  });
}

/** An offer region priced in a currency Play no longer bills the region in */
export interface PlayOfferCurrencyMismatch {
  region: string;
  /** 1-based phase */
  phase: number;
  /** The currency of the offer's price or amount off */
  currency: string;
  /** The currency Play bills the region in now */
  expected: string;
  amount: Decimal;
}

/**
 * Regions of `offer` whose price or amount off is in another currency than
 * the one Play bills the region in now (`base.territories[r].currency`, read
 * from Play's live data). Play refuses the whole offer when one is sent at
 * the current regions version. Regions the base state doesn't know are not
 * judged.
 */
export function playOfferCurrencyMismatches(offer: PlayOfferState, base: ProductPriceState): PlayOfferCurrencyMismatch[] {
  const out: PlayOfferCurrencyMismatch[] = [];
  offer.phases.forEach((phase, i) => {
    for (const region of Object.keys(phase.regions).sort()) {
      const config = phase.regions[region];
      if (config.type !== 'price' && config.type !== 'absoluteDiscount') continue;
      const expected = base.territories[region]?.currency;
      if (expected && expected !== config.currency) out.push({ region, phase: i + 1, currency: config.currency, expected, amount: config.amount });
    }
  });
  return out;
}

/** "AR: billing now in USD (the offer has ARS 4999 in phase 1)" for each mismatch */
export function describePlayOfferCurrencyMismatches(mismatches: PlayOfferCurrencyMismatch[]): string {
  return mismatches.map((m) => `${m.region}: billing now in ${m.expected} (the offer has ${m.currency} ${m.amount} in phase ${m.phase})`).join('; ');
}

/** The base state as stored: each region's currency is the one its price is in (for a pinned older regions version) */
function storedCurrencies(base: ProductPriceState): ProductPriceState {
  const territories: ProductPriceState['territories'] = {};
  for (const [region, state] of Object.entries(base.territories)) territories[region] = state.current ? { ...state, currency: state.current.currency } : state;
  return { ...base, territories };
}

// ---------------------------------------------------------------------------
// Planning from specs

export interface PlayOfferPreview {
  offerId: string;
  /** What the offer will be once applied */
  state: PlayOfferState['state'];
  eligibility: string;
  targeting: PlayTargeting;
  phases: string[];
  tags: string[];
  regionsVersion?: string;
  /** The offer's start and end time once applied (RFC 3339); absent = none */
  startTime?: string;
  endTime?: string;
  /** The offer as it is now (absent for a create): state, eligibility, tags and times before the plan */
  before?: { state: PlayOfferState['state']; eligibility: string; targeting: PlayTargeting; tags: string[]; startTime?: string; endTime?: string };
  /** "endTime: none -> 2027-01-31T00:00:00Z" for each time the plan sets, changes or clears */
  timeChanges: string[];
  /** Tags the plan adds and removes */
  tagChanges: { added: string[]; removed: string[] };
  /** Set when the plan changes the eligibility */
  eligibilityChange?: { from: string; to: string };
  /** Per region: base price, offer price, discount */
  rows: PlayPreviewRow[];
  /** Regions whose offer price the plan changes, with before and after */
  changes: Array<{ region: string; phase: number; before: PlayPhaseRegionPrice | null; after: PlayPhaseRegionPrice | null }>;
}

export interface PlayOfferPlanInput {
  spec: OfferSpec;
  /** The base plan's billing period (ISO 8601) */
  billingPeriod: string;
  base: ProductPriceState;
  /** The base plan's offers as read */
  existing: StoreOffer[];
  /** percentOfCurrent: Play's prices for the exact targets */
  snapped?: PlayDerivationInput['snapped'];
  /** regionsVersion.version for create and patch (spec.play.regionsVersion wins) */
  regionsVersion?: string;
  /**
   * Play's current regions version, the one `base`'s region currencies
   * (`territories[r].currency`) were read at. When the spec pins another
   * version, region currencies aren't checked against Play's current ones.
   */
  currentRegionsVersion?: string;
  deviationThreshold?: Decimal;
  /** Rates for regions Play moved to a new billing currency (default: the built-in fallback rates); see derivePlayPhasePrices */
  conversionRates?: ConversionRates[];
  /** strategy pricing: the plan's createdAt (PPP staleness policy) */
  now?: Date;
  /** strategy pricing: Play's own conversion, for currencies no offline rate covers */
  storeRates?: StoreExchangeRates;
}

export interface PlanPlayOffersInput {
  app: AppRef;
  inputs: PlayOfferPlanInput[];
  id?: string;
  createdAt?: string;
  description?: string;
}

/** The spec's single phase: pay up front = one recurrence, pay as you go = `periods` recurrences */
export function playSpecPhase(spec: OfferSpec): { duration: string; recurrenceCount: number } {
  return { duration: spec.duration, recurrenceCount: spec.mode === 'PAY_UP_FRONT' ? 1 : spec.periods ?? 1 };
}

function targetingOf(spec: OfferSpec): PlayTargeting | undefined {
  return spec.eligibility?.type === 'play.targeting' ? spec.eligibility.rule : undefined;
}

function skipReason(row: PlayPreviewRow): PlanSkip['reason'] {
  const codes = row.flags.filter((f) => f.severity === 'error').map((f) => f.code);
  if (codes.includes('NO_CURRENT_PRICE')) return 'NOT_CONFIGURED';
  if (codes.includes('CURRENCY_MISMATCH')) return 'CURRENCY_MISMATCH';
  if (codes.includes('NO_PLAY_PRICE')) return 'UNRESOLVED_PRICE_POINT';
  if (codes.includes('NO_AMOUNT')) return 'NO_TARGET';
  return 'INVALID_TARGET';
}

function makePlayOp(
  kind: PlayOfferOpKind,
  product: ProductRef,
  before: PlayOfferState | null,
  after: PlayOfferState | null,
  regionsVersion: string | undefined,
  note?: string
): Omit<PlayOfferOp, 'id'> {
  const offer = (after ?? before)!;
  const op: Omit<PlayOfferOp, 'id' | 'idempotencyKey'> = {
    kind,
    platform: 'google',
    target: { product, offer: { kind: 'play.offer', key: offer.key } },
    before,
    after,
    ...(regionsVersion ? { regionsVersion } : {}),
    ...(note ? { note } : {}),
  };
  return { ...op, idempotencyKey: computePlayOfferIdempotencyKey(op) };
}

function previewOf(state: PlayOfferState, rows: PlayPreviewRow[], regionsVersion: string | undefined, before?: PlayOfferState): PlayOfferPreview {
  const eligibility = describePlayTargeting(state.targeting);
  const was = before ? describePlayTargeting(before.targeting) : undefined;
  return {
    offerId: state.key,
    state: state.state,
    eligibility,
    targeting: state.targeting,
    phases: state.phases.map(describePlayPhase),
    tags: state.tags,
    ...(regionsVersion ? { regionsVersion } : {}),
    ...(state.startTime ? { startTime: state.startTime } : {}),
    ...(state.endTime ? { endTime: state.endTime } : {}),
    ...(before
      ? {
          before: {
            state: before.state,
            eligibility: was!,
            targeting: before.targeting,
            tags: before.tags,
            ...(before.startTime ? { startTime: before.startTime } : {}),
            ...(before.endTime ? { endTime: before.endTime } : {}),
          },
        }
      : {}),
    timeChanges: playOfferWindowChanges(before ?? null, state),
    tagChanges: {
      added: state.tags.filter((t) => !before?.tags.includes(t)),
      removed: before ? before.tags.filter((t) => !state.tags.includes(t)) : [],
    },
    ...(before && !sameTargeting(before.targeting, state.targeting) ? { eligibilityChange: { from: was!, to: eligibility } } : {}),
    rows,
    changes: [],
  };
}

function priceChanges(before: PlayOfferState | null, after: PlayOfferState): PlayOfferPreview['changes'] {
  const regions = before ? changedPlayRegions(before, after) : Object.keys(after.regions).sort();
  const out: PlayOfferPreview['changes'] = [];
  for (const region of regions) {
    after.phases.forEach((phase, i) => {
      out.push({ region, phase: i + 1, before: before?.phases[i]?.regions[region] ?? null, after: phase.regions[region] ?? null });
    });
  }
  return out;
}

/** `state` with the spec's start and end time: absent keeps what it has, null clears, a timestamp sets */
export function withPlayOfferTimes(state: PlayOfferState, times: { startTime?: string | null; endTime?: string | null }): PlayOfferState {
  const out: PlayOfferState = { ...state };
  for (const field of ['startTime', 'endTime'] as const) {
    const value = times[field];
    if (value === null) delete out[field];
    else if (value !== undefined) out[field] = value;
  }
  return out;
}

/**
 * Why `state`'s times can't be planned, or undefined: the end must be after
 * the start, and an end time the plan sets (not one the offer already has)
 * must not have passed at `now` (the plan's createdAt).
 */
export function playOfferTimesProblem(state: PlayOfferState, previous: PlayOfferState | null, now: number): string | undefined {
  if (state.startTime && state.endTime && Date.parse(state.endTime) <= Date.parse(state.startTime)) {
    return `endTime ${state.endTime} is not after startTime ${state.startTime}`;
  }
  const setsEnd = state.endTime !== undefined && (previous?.endTime === undefined || Date.parse(previous.endTime) !== Date.parse(state.endTime));
  if (setsEnd && Date.parse(state.endTime!) <= now) {
    return `endTime ${state.endTime} has already passed (the plan is made at ${new Date(now).toISOString()}); set a later one, or null to clear it`;
  }
  return undefined;
}

/** Plan one Play offer: create it, change it, activate it, leave it, or refuse with the reason */
function planPlayOne(input: PlayOfferPlanInput, now: number): { entry: OfferPlanEntry; op?: Omit<PlayOfferOp, 'id'>; skipped: PlanSkip[]; warnings: string[] } {
  const { spec } = input;
  const product = spec.productRef;
  const entry: OfferPlanEntry = { product, kind: 'play.offer', specId: spec.id, key: spec.id, action: 'refused', changes: [], refusals: [], warnings: [] };
  const skipped: PlanSkip[] = [];
  const refuse = (code: OfferRefusalCode, message: string) => {
    entry.refusals.push({ code, message });
    return { entry, skipped, warnings: entry.warnings };
  };
  if (spec.kind !== 'play.offer' || product.platform !== 'google' || product.type !== 'subscription') {
    return refuse('UNSUPPORTED_PRICING', 'A Play offer belongs to a Google Play base plan (subscription productId + basePlanId)');
  }
  const targeting = targetingOf(spec);
  if (!targeting) return refuse('MISSING_SETTINGS', 'A Play offer needs eligibility { type: "play.targeting", rule } (developerDetermined, acquisition or upgrade)');
  const regionsVersion = spec.play?.regionsVersion ?? input.regionsVersion;
  if (!regionsVersion) return refuse('MISSING_SETTINGS', "Play needs a regionsVersion to create or change an offer and none could be read; set play.regionsVersion in the spec (the version your base plan's regions use, e.g. \"2025/03\")");

  // Region currencies are known for Play's current regions version only
  const pinnedOther = input.currentRegionsVersion !== undefined && regionsVersion !== input.currentRegionsVersion;
  const base = pinnedOther ? storedCurrencies(input.base) : input.base;
  if (pinnedOther) {
    entry.warnings.push(`play.regionsVersion ${regionsVersion} is not Play's current regions version (${input.currentRegionsVersion}); region billing currencies are not checked against it, so Play refuses the offer if a region's currency differs at ${regionsVersion}.`);
  }

  const phase = playSpecPhase(spec);
  const pricing = spec.pricing as PlayPhasePricing;
  const problem = playPricingProblem(pricing, phase, input.billingPeriod);
  if (problem) return refuse('UNSUPPORTED_PRICING', problem);
  if (spec.mode === 'FREE_TRIAL' && pricing.type !== 'free') return refuse('UNSUPPORTED_PRICING', 'A free trial is priced { type: "free" }');

  const rows = derivePlayPhasePrices({
    pricing,
    phase,
    billingPeriod: input.billingPeriod,
    base,
    territories: spec.territories,
    ...(input.snapped ? { snapped: input.snapped } : {}),
    ...(spec.play?.deviationThreshold ?? input.deviationThreshold ? { deviationThreshold: spec.play?.deviationThreshold ?? input.deviationThreshold } : {}),
    ...(input.conversionRates ? { conversionRates: input.conversionRates } : {}),
    ...(input.now ? { now: input.now } : {}),
    ...(input.storeRates ? { storeRates: input.storeRates } : {}),
  });
  const strategy = playStrategyTargets({ pricing, base, territories: spec.territories, ...(input.now ? { now: input.now } : {}), ...(input.storeRates ? { storeRates: input.storeRates } : {}) });
  if (strategy && pricing.type === 'strategy') {
    entry.warnings.push(...describeStrategyOffer(pricing, strategy, 'google'));
    entry.strategy = {
      strategy: pricing.strategy,
      base: pricing.base,
      filled: strategy.filled,
      pppPastLimit: strategy.pppPastLimit,
      needsStoreRates: strategy.needsStoreRates,
      referenceData: strategy.referenceData,
      territories: strategy.details,
    };
  }
  for (const row of rows) {
    for (const f of row.flags) if (f.severity === 'warning') entry.warnings.push(`${row.region}: ${f.message}`);
    if (!row.ok) skipped.push({ product, territory: row.region, offerKey: spec.id, reason: skipReason(row), detail: row.flags.filter((f) => f.severity === 'error').map((f) => f.message).join('; ') });
  }
  const ok = rows.filter((r) => r.ok);
  const target: PlayOfferState = withPlayOfferTimes(
    {
      kind: 'play.offer',
      key: spec.id,
      state: spec.play?.state ?? 'ACTIVE',
      phases: [{ ...phase, regions: Object.fromEntries(ok.map((r) => [r.region, r.config!])) }],
      targeting,
      tags: [...new Set(spec.tags ?? [])].sort(),
      regions: Object.fromEntries(ok.map((r) => [r.region, { newSubscriberAvailability: r.newSubscriberAvailability }])),
    },
    spec
  );
  entry.play = previewOf(target, rows, regionsVersion);

  const closed = ok.filter((r) => !r.newSubscriberAvailability).map((r) => r.region);
  if (closed.length) entry.warnings.push(`${closed.join(', ')}: the base plan is closed to new subscribers there, so the offer is too (it follows the base plan)`);
  if (pricing.type === 'percentOfCurrent' || pricing.type === 'strategy') {
    entry.warnings.push("Play has no price ladder: each target is made a valid price with Play's own price conversion (convertRegionPrices), so the rule's snap mode doesn't apply.");
  }
  if (pricing.type === 'play.relativeDiscount' && compareDecimal(normalizeDecimal(pricing.fraction), '0.5') !== 0) {
    entry.warnings.push(
      `relativeDiscount ${normalizeDecimal(pricing.fraction)} is sent as the share taken off (${trimPercent(pricing.fraction)}% off), as the Android Publisher reference describes it ("a value of 0.8 represents an 80% discount"). Not yet confirmed on a test app: check the offer price in Play Console after applying.`
    );
  }
  if (pricing.type === 'play.absoluteDiscount' || pricing.type === 'play.relativeDiscount') {
    entry.warnings.push('Play works out discounted prices itself; the offer prices shown are estimates (rounded to the currency unit).');
  }
  entry.warnings.push("The offer isn't made available in locations Play launches later (no otherRegionsConfig); add those in Play Console if you want them.");

  if (Object.keys(target.regions).length === 0) return refuse('NO_PRICES', 'No region has a usable offer price; see the skipped regions');

  const matches = input.existing.filter((o) => o.kind === 'play.offer' && o.key === spec.id);
  if (matches.length > 1) return refuse('AMBIGUOUS_OFFER', `${matches.length} offers on this base plan have the ID "${spec.id}"`);
  if (matches.length === 0) {
    const timesProblem = playOfferTimesProblem(target, null, now);
    if (timesProblem) return refuse('INVALID_SCHEDULE', `The Play offer "${spec.id}": ${timesProblem}`);
    entry.action = 'create';
    entry.play.changes = priceChanges(null, target);
    return {
      entry,
      op: makePlayOp('createOffer', product, null, target, regionsVersion, target.state === 'ACTIVE' ? 'created as a draft, then activated' : 'created as a draft'),
      skipped,
      warnings: entry.warnings,
    };
  }

  const existing = matches[0];
  const current = existing.play?.offer;
  const unreadable = storeOfferProblems(existing);
  if (!current || unreadable.length > 0) {
    return refuse('OFFER_UNREADABLE', `The existing Play offer "${spec.id}" can't be read unambiguously (${unreadable.slice(0, 3).join('; ') || 'no offer details'})`);
  }
  if (!samePlayPhaseTerms(current, target)) {
    return refuse(
      'TERMS_IMMUTABLE',
      `The Play offer "${spec.id}" already exists with other phases (${current.phases.map(describePlayPhase).join('; ')}). PricingKit doesn't change an existing offer's phase durations or recurrences; create the offer under a new ID.`
    );
  }
  // Same phase terms: regions the spec doesn't price keep their price; targeting and tags follow the spec;
  // start and end time follow it where it gives them (null clears) and are kept otherwise
  const merged: PlayOfferState = withPlayOfferTimes(
    {
      ...current,
      phases: current.phases.map((p, i) => ({ ...p, regions: { ...p.regions, ...target.phases[i].regions } })),
      targeting,
      tags: target.tags,
      // Existing regions keep their availability; regions the spec adds follow the base plan's
      regions: { ...target.regions, ...current.regions },
    },
    spec
  );
  return planExistingPlayOffer({
    entry,
    product,
    current,
    merged,
    rows,
    priced: ok.map((r) => r.region),
    regionsVersion,
    base,
    allowTagRemoval: spec.play?.allowTagRemoval === true,
    wantState: target.state,
    skipped,
    now,
    hints: {
      tagRemoval: (removed) =>
        `The spec leaves out tag${removed.length > 1 ? 's' : ''} ${removed.join(', ')} that the Play offer "${spec.id}" has. Tags tell the app how to treat the offer (e.g. whether a paywall may show it), so PricingKit doesn't drop them silently: add them to the spec's tags, or set play.allowTagRemoval: true to remove them.`,
      currencyFix: (regions) =>
        `Include ${regions.join(', ')} in this spec's territories so the offer gets a price in the new currency (converted from the base price), or re-price the base plan in it first (pricingkit plan).`,
    },
  });
}

interface ExistingPlayOfferChange {
  entry: OfferPlanEntry;
  product: ProductRef;
  current: PlayOfferState;
  /** The offer as the plan leaves it */
  merged: PlayOfferState;
  rows: PlayPreviewRow[];
  /** Regions the plan priced (listed as already at target when nothing changes) */
  priced: string[];
  regionsVersion: string;
  base: ProductPriceState;
  allowTagRemoval: boolean;
  /** The state a spec asks for: an offer already matching it is activated when that is ACTIVE. Absent (web edits): never activated here. */
  wantState?: PlayOfferState['state'];
  skipped: PlanSkip[];
  now: number;
  /** How the caller lets a tag go / gives a moved region its new currency (spec or web wording) */
  hints: { tagRemoval: (removed: string[]) => string; currencyFix: (regions: string[]) => string };
}

/**
 * The second half of planning a change to an existing Play offer, shared by
 * spec plans and web edits: preview, start/end time checks, tag removal
 * consent, region currencies, then an updateOffer / updateOfferPrices op (or
 * activateOffer, or nothing).
 */
function planExistingPlayOffer(x: ExistingPlayOfferChange): { entry: OfferPlanEntry; op?: Omit<PlayOfferOp, 'id'>; skipped: PlanSkip[]; warnings: string[] } {
  const { entry, product, current, merged, rows, regionsVersion, base, skipped, now } = x;
  const key = current.key;
  const refuse = (code: OfferRefusalCode, message: string) => {
    entry.refusals.push({ code, message });
    entry.action = 'refused';
    return { entry, skipped, warnings: entry.warnings };
  };
  entry.play = previewOf(merged, rows, regionsVersion, current);
  const timesProblem = playOfferTimesProblem(merged, current, now);
  if (timesProblem) return refuse('INVALID_SCHEDULE', `The Play offer "${key}": ${timesProblem}`);
  for (const line of entry.play.timeChanges) entry.warnings.push(line);
  const stale = playOfferCurrencyMismatches(merged, base);
  const { added, removed } = entry.play.tagChanges;
  if (removed.length > 0 && !x.allowTagRemoval) return refuse('TAG_REMOVAL', x.hints.tagRemoval(removed));
  for (const tag of removed) entry.warnings.push(`removes tag ${tag}`);
  for (const tag of added) entry.warnings.push(`adds tag ${tag}`);
  if (entry.play.eligibilityChange) entry.warnings.push(`eligibility ${entry.play.eligibilityChange.from} → ${entry.play.eligibilityChange.to}`);
  if (samePlayOfferContent(current, merged)) {
    if (stale.length > 0) {
      entry.warnings.push(`${describePlayOfferCurrencyMismatches(stale)}. Google Play bills these regions in a new currency now; any later change to this offer's prices needs a price in it there first.`);
    }
    if (x.wantState === 'ACTIVE' && current.state !== 'ACTIVE') {
      entry.action = 'activate';
      entry.play.state = 'ACTIVE';
      entry.warnings.push(`The offer already matches the spec; the plan activates it (it is ${current.state}).`);
      return { entry, op: makePlayOp('activateOffer', product, current, { ...current, state: 'ACTIVE' }, undefined), skipped, warnings: entry.warnings };
    }
    if (x.wantState === 'DRAFT' && current.state !== 'DRAFT') entry.warnings.push(`The spec asks for a draft, but the offer is ${current.state}; a Play offer can't return to draft.`);
    entry.action = 'none';
    for (const region of x.priced) skipped.push({ product, territory: region, offerKey: key, reason: 'ALREADY_AT_TARGET' });
    return { entry, skipped, warnings: entry.warnings };
  }
  // A patch that sends regions sends every region of the offer: one kept in a currency Play no longer bills it in fails
  // the whole patch. A start/end time patch alone names only the times in updateMask (PlayAdapter.applyOffer skips the check too).
  const timesOnly = changedPlayOfferFields(current, merged).every((f) => f === 'startTime' || f === 'endTime');
  if (stale.length > 0 && timesOnly) {
    entry.warnings.push(`${describePlayOfferCurrencyMismatches(stale)}. Google Play bills these regions in a new currency now; this plan changes only the offer's start or end time, but any later change to its prices needs a price in it there first.`);
  } else if (stale.length > 0) {
    const regions = [...new Set(stale.map((m) => m.region))];
    return refuse(
      'REGION_CURRENCY_CHANGED',
      `Google Play bills ${regions.join(', ')} in a new currency now, and the Play offer "${key}" still prices ${regions.length > 1 ? 'them' : 'it'} in the old one: ${describePlayOfferCurrencyMismatches(stale)}. A change sends the whole offer, so Play would refuse it. ${x.hints.currencyFix(regions)}`
    );
  }
  const timesChange = !samePlayOfferWindow(current, merged);
  const eligibilityOrTags = !sameTargeting(current.targeting, merged.targeting) || added.length > 0 || removed.length > 0;
  const pricesOnly = !eligibilityOrTags && !timesChange;
  if (timesChange) {
    entry.warnings.push("Changing an existing offer's start or end time: whether Play accepts this (on an active offer, or a start time in the past) is not confirmed; Play's refusal is shown if it doesn't.");
  }
  if (eligibilityOrTags) {
    entry.warnings.push("Changing an existing offer's eligibility or tags: whether Play accepts this for an active offer is not confirmed; Play's refusal is shown if it doesn't.");
  }
  if (x.wantState === 'ACTIVE' && current.state !== 'ACTIVE') entry.warnings.push(`The offer is ${current.state}; this plan changes it but doesn't activate it. Apply, then plan again to activate it.`);
  entry.action = pricesOnly ? 'updatePrices' : 'update';
  entry.play.changes = priceChanges(current, merged);
  return { entry, op: makePlayOp(pricesOnly ? 'updateOfferPrices' : 'updateOffer', product, current, merged, regionsVersion), skipped, warnings: entry.warnings };
}

/**
 * Plan every Play offer in `inputs` into one ChangeSet. Refused offers get
 * no op; their entries say why. The result's `hash` is what an apply must
 * pass as `confirm`.
 */
export function planPlayOfferChanges(input: PlanPlayOffersInput): OfferPlan {
  const entries: OfferPlanEntry[] = [];
  const ops: Array<Omit<PlayOfferOp, 'id'>> = [];
  const skipped: PlanSkip[] = [];
  const warnings: Array<{ index: number; message: string }> = [];
  const keys = new Set<string>();
  const now = Date.parse(input.createdAt ?? new Date().toISOString());
  for (const item of input.inputs) {
    const result = planPlayOne(item, now);
    const targetKey = `${productKey(item.spec.productRef)}|play.offer|${item.spec.id}`;
    if (keys.has(targetKey)) {
      result.entry.refusals.push({ code: 'AMBIGUOUS_OFFER', message: `Another offer in this plan already targets "${item.spec.id}" on this base plan` });
      result.entry.action = 'refused';
      delete result.op;
    }
    keys.add(targetKey);
    if (result.op) {
      result.entry.opId = `op-${String(ops.length + 1).padStart(4, '0')}`;
      for (const w of result.warnings) warnings.push({ index: ops.length, message: w });
      ops.push(result.op);
    }
    entries.push(result.entry);
    skipped.push(...result.skipped);
  }
  return finishPlan(input, ops, entries, skipped, warnings, 'offers');
}

function finishPlan(
  input: { app: AppRef; id?: string; createdAt?: string; description?: string },
  ops: Array<Omit<PlayOfferOp, 'id'>>,
  entries: OfferPlanEntry[],
  skipped: PlanSkip[],
  warnings: Array<{ index: number; message: string }>,
  prefix: string
): OfferPlan {
  const numbered = ops.map((op, i) => ({ id: `op-${String(i + 1).padStart(4, '0')}`, ...op }) as PlayOfferOp);
  const createdAt = input.createdAt ?? new Date().toISOString();
  const changeSet: ChangeSet = {
    schemaVersion: CHANGESET_SCHEMA_VERSION,
    kind: CHANGESET_KIND,
    id: input.id ?? `${prefix}-${createdAt.replace(/[^0-9]/g, '').slice(0, 14)}-${changeSetHash({ app: input.app, ops: numbered }).slice(0, 8)}`,
    createdAt,
    ...(input.description ? { description: input.description } : {}),
    app: input.app,
    ops: numbered,
    ...(skipped.length > 0 ? { skipped } : {}),
    ...(warnings.length > 0 ? { warnings: warnings.map((w) => ({ opId: numbered[w.index].id, message: w.message })) } : {}),
  };
  const problems = checkChangeSetRules(changeSet);
  if (problems.length > 0) throw new ChangeSetValidationError(problems);
  return { changeSet, hash: changeSetHash(changeSet), entries };
}

// ---------------------------------------------------------------------------
// Activating, deactivating and deleting an existing offer

export interface PlayOfferLifecycleInput {
  app: AppRef;
  product: ProductRef;
  /** The base plan's offers, as read now */
  existing: StoreOffer[];
  key: string;
  action: 'activate' | 'deactivate' | 'delete' | 'schedule';
  /** schedule: the new start / end time (RFC 3339); absent = keep, null = clear */
  startTime?: string | null;
  endTime?: string | null;
  /** Kept on a delete op so its undo can re-create the offer; schedule: the regionsVersion.version its patch sends */
  regionsVersion?: string;
  createdAt?: string;
  id?: string;
}

export class PlayOfferLifecycleError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PlayOfferLifecycleError';
  }
}

/** A one-op plan that activates, deactivates, deletes or (re)schedules an existing Play offer */
export function planPlayOfferLifecycle(input: PlayOfferLifecycleInput): OfferPlan {
  const matches = input.existing.filter((o) => o.kind === 'play.offer' && (o.key === input.key || o.storeId === input.key));
  if (matches.length !== 1) throw new PlayOfferLifecycleError(matches.length ? `${matches.length} Play offers match "${input.key}"` : `No Play offer "${input.key}"`);
  const offer = matches[0];
  const current = offer.play?.offer;
  const unreadable = storeOfferProblems(offer);
  if (!current || unreadable.length) throw new PlayOfferLifecycleError(`The Play offer "${input.key}" can't be read unambiguously (${unreadable.slice(0, 3).join('; ')})`);
  let op: Omit<PlayOfferOp, 'id'>;
  const warnings: string[] = [];
  switch (input.action) {
    case 'activate':
      if (current.state === 'ACTIVE') throw new PlayOfferLifecycleError(`The Play offer "${current.key}" is already active`);
      op = makePlayOp('activateOffer', input.product, current, { ...current, state: 'ACTIVE' }, undefined);
      if (current.state === 'DRAFT') warnings.push("An activated offer can't return to draft or be deleted; undo deactivates it.");
      break;
    case 'deactivate':
      if (current.state !== 'ACTIVE') throw new PlayOfferLifecycleError(`Only an active offer can be deactivated; "${current.key}" is ${current.state}`);
      op = makePlayOp('deactivateOffer', input.product, current, { ...current, state: 'INACTIVE' }, undefined);
      warnings.push('Subscribers who took the offer keep it; new customers can no longer get it.');
      break;
    case 'schedule': {
      if (input.startTime === undefined && input.endTime === undefined) throw new PlayOfferLifecycleError('Give a start time, an end time, or both (an end time of none clears it)');
      if (!input.regionsVersion) throw new PlayOfferLifecycleError("Play needs a regionsVersion to change an offer and none could be read");
      const after = withPlayOfferTimes(current, input);
      if (samePlayOfferContent(current, after)) throw new PlayOfferLifecycleError(`The Play offer "${current.key}" already has these start and end times`);
      const problem = playOfferTimesProblem(after, current, Date.parse(input.createdAt ?? new Date().toISOString()));
      if (problem) throw new PlayOfferLifecycleError(`The Play offer "${current.key}": ${problem}`);
      op = makePlayOp('updateOffer', input.product, current, after, input.regionsVersion, playOfferWindowChanges(current, after).join('; '));
      warnings.push(...playOfferWindowChanges(current, after));
      warnings.push("Whether Play accepts a start or end time change on an active offer (or a start time in the past) is not confirmed; Play's refusal is shown if it doesn't. Undo restores the earlier times.");
      break;
    }
    case 'delete':
      if (current.state !== 'DRAFT') throw new PlayOfferLifecycleError(`Google Play deletes only draft offers; "${current.key}" is ${current.state} (deactivate it instead)`);
      op = makePlayOp('deleteOffer', input.product, current, null, input.regionsVersion, 'Deleting is irreversible; applying needs force.deleteOffers');
      warnings.push('Deleting a Play offer is irreversible; applying needs force (--force-delete).');
      break;
  }
  const entry: OfferPlanEntry = {
    product: input.product,
    kind: 'play.offer',
    specId: current.key,
    key: current.key,
    action: 'none',
    opId: 'op-0001',
    changes: [],
    refusals: [],
    warnings,
    play: previewOf(op.after ?? current, [], input.regionsVersion, current),
  };
  return finishPlan(
    { app: input.app, id: input.id ?? `offer-${input.action}-${(input.createdAt ?? new Date().toISOString()).replace(/[^0-9]/g, '').slice(0, 14)}`, ...(input.createdAt ? { createdAt: input.createdAt } : {}) },
    [op],
    [entry],
    [],
    warnings.map((message) => ({ index: 0, message })),
    'offer'
  );
}

// ---------------------------------------------------------------------------
// Editing an existing offer (the web app's Edit): per-phase prices, regions
// added from the base plan, tags, eligibility, start and end time

/** One phase's new pricing in an edit, or `keep` (its regions keep their prices) */
export type PlayPhaseEdit = PlayPhasePricing | { type: 'keep' };

export interface PlayOfferEdit {
  /** The offer's offerId */
  key: string;
  /** One entry per phase of the offer, in order; absent = every phase keeps its prices */
  phases?: PlayPhaseEdit[];
  /** Regions of the base plan to add to the offer (every phase must price them) */
  addRegions?: string[];
  /** The offer's tags after the edit; absent = keep */
  tags?: string[];
  /** The offer's eligibility after the edit; absent = keep */
  targeting?: PlayTargeting;
  /** Absent = keep, null = clear, a timestamp = set (RFC 3339) */
  startTime?: string | null;
  endTime?: string | null;
  /** Consent to remove tags the offer has and `tags` leaves out (otherwise TAG_REMOVAL) */
  allowTagRemoval?: boolean;
}

export interface PlayOfferEditInput {
  app: AppRef;
  product: ProductRef;
  /** The base plan's billing period (ISO 8601) */
  billingPeriod: string;
  base: ProductPriceState;
  /** The base plan's offers as read */
  existing: StoreOffer[];
  edit: PlayOfferEdit;
  /** percentOfCurrent phases: Play's prices for the exact targets (playOfferEditTargets), by phase index */
  snapped?: Array<PlayDerivationInput['snapped'] | undefined>;
  /** regionsVersion.version for the patch (Play's current one) */
  regionsVersion?: string;
  deviationThreshold?: Decimal;
  conversionRates?: ConversionRates[];
  /** strategy phases: Play's own conversion, for currencies no offline rate covers */
  storeRates?: StoreExchangeRates;
  createdAt?: string;
  id?: string;
}

/** The regions a phase edit prices: a fixed price or amount off names its own; any other rule covers the offer's regions and the added ones */
export function playPhaseEditRegions(offer: PlayOfferState, rule: PlayPhaseEdit, addRegions: string[] = []): string[] {
  if (rule.type === 'keep') return [];
  if (rule.type === 'fixed') return Object.keys(rule.prices).sort();
  if (rule.type === 'play.absoluteDiscount') return Object.keys(rule.amounts).sort();
  return [...new Set([...Object.keys(offer.regions), ...addRegions])].sort();
}

/** A phase whose every region is free (a free trial): it stays free, and only a free rule can price it */
function freePhase(phase: PlayOfferState['phases'][number]): boolean {
  const configs = Object.values(phase.regions);
  return configs.length > 0 && configs.every((c) => c.type === 'free');
}

/**
 * percentOfCurrent and strategy phases of an edit: each region's exact
 * target, by phase index (undefined for other phases), for the adapter to
 * price with Play's conversion and pass back as `snapped`. Strategy phases
 * need `now` (the plan's createdAt) and, for currencies no offline rate
 * covers, `storeRates`, as the plan gets them.
 */
export function playOfferEditTargets(
  offer: PlayOfferState,
  edit: PlayOfferEdit,
  billingPeriod: string,
  base: ProductPriceState,
  conversionRates?: ConversionRates[],
  strategy: { now?: Date; storeRates?: StoreExchangeRates } = {}
): Array<Record<string, { currency: string; amount: Decimal }> | undefined> {
  return offer.phases.map((phase, i) => {
    const rule = edit.phases?.[i];
    if (!rule || (rule.type !== 'percentOfCurrent' && rule.type !== 'strategy')) return undefined;
    const territories = playPhaseEditRegions(offer, rule, edit.addRegions);
    return playPercentTargets({
      pricing: rule,
      phase,
      billingPeriod,
      base,
      territories,
      ...(conversionRates ? { conversionRates } : {}),
      ...(strategy.now ? { now: strategy.now } : {}),
      ...(strategy.storeRates ? { storeRates: strategy.storeRates } : {}),
    });
  });
}

/** Whether an edit prices any phase by strategy (the adapter then reads Play's conversion rates for currencies the offline tables lack) */
export function playOfferEditUsesStrategy(edit: PlayOfferEdit): boolean {
  return (edit.phases ?? []).some((p) => p.type === 'strategy');
}

/**
 * Plan an edit of one existing Play offer into a one-op ChangeSet
 * (updateOffer, or updateOfferPrices when only prices change), or a plan with
 * no op and the entry saying why (refusals) or that nothing changes. The
 * offer's phase terms (how many phases, their durations and recurrences)
 * never change (TERMS_IMMUTABLE); regions are only added, never removed.
 * A region a rule can't price keeps its price (an added one isn't added) and
 * is listed in `skipped` with the reason; every other region is priced, with
 * warnings, never skipped (board decisions 2026-12-14, PRI-227).
 */
export function planPlayOfferEdit(input: PlayOfferEditInput): OfferPlan {
  const { edit, product, base } = input;
  const now = Date.parse(input.createdAt ?? new Date().toISOString());
  const entry: OfferPlanEntry = { product, kind: 'play.offer', specId: edit.key, key: edit.key, action: 'refused', changes: [], refusals: [], warnings: [] };
  const skipped: PlanSkip[] = [];
  const finish = (op?: Omit<PlayOfferOp, 'id'>) => {
    if (op) entry.opId = 'op-0001';
    return finishPlan(
      { app: input.app, id: input.id ?? `offer-edit-${(input.createdAt ?? new Date(now).toISOString()).replace(/[^0-9]/g, '').slice(0, 14)}`, createdAt: input.createdAt ?? new Date(now).toISOString() },
      op ? [op] : [],
      [entry],
      skipped,
      op ? entry.warnings.map((message) => ({ index: 0, message })) : [],
      'offer'
    );
  };
  const refuse = (code: OfferRefusalCode, message: string) => {
    entry.refusals.push({ code, message });
    entry.action = 'refused';
    return finish();
  };

  if (product.platform !== 'google' || product.type !== 'subscription') return refuse('UNSUPPORTED_PRICING', 'A Play offer belongs to a Google Play base plan (subscription productId + basePlanId)');
  const matches = input.existing.filter((o) => o.kind === 'play.offer' && o.key === edit.key);
  if (matches.length !== 1) return refuse(matches.length ? 'AMBIGUOUS_OFFER' : 'OFFER_UNREADABLE', matches.length ? `${matches.length} offers on this base plan have the ID "${edit.key}"` : `No Play offer "${edit.key}" on this base plan`);
  const offer = matches[0];
  const current = offer.play?.offer;
  const unreadable = storeOfferProblems(offer);
  if (!current || unreadable.length > 0) {
    return refuse('OFFER_UNREADABLE', `The Play offer "${edit.key}" can't be read unambiguously (${unreadable.slice(0, 3).join('; ') || 'no offer details'}), so PricingKit doesn't change it`);
  }
  if (!input.regionsVersion) return refuse('MISSING_SETTINGS', 'Play reported no regions version, which an offer change needs; nothing was planned');
  const rules = edit.phases ?? current.phases.map((): PlayPhaseEdit => ({ type: 'keep' }));
  if (rules.length !== current.phases.length) {
    return refuse('TERMS_IMMUTABLE', `The Play offer "${edit.key}" has ${current.phases.length} phase${current.phases.length > 1 ? 's' : ''}; an edit prices each of them and can't add or remove one (create a new offer for other phases)`);
  }
  const tags = edit.tags ? [...new Set(edit.tags)].sort() : current.tags;
  if (tags.length > MAX_PLAY_OFFER_TAGS) return refuse('MISSING_SETTINGS', `Play allows at most ${MAX_PLAY_OFFER_TAGS} offer tags`);
  const badTag = tags.find((t) => !PLAY_OFFER_TAG_PATTERN.test(t));
  if (badTag !== undefined) return refuse('MISSING_SETTINGS', `tag "${badTag}": starts with a lower-case letter; lower-case letters, digits and hyphens only, at most 20 characters`);

  const addRegions = [...new Set(edit.addRegions ?? [])].sort();
  for (const region of addRegions) {
    if (region in current.regions) return refuse('MISSING_SETTINGS', `${region} is already a region of the offer`);
    if (!(region in base.territories)) return refuse('MISSING_SETTINGS', `${region} is not a region of the base plan, so the offer can't be offered there`);
  }
  const allowed = new Set([...Object.keys(current.regions), ...addRegions]);
  const rows: PlayPreviewRow[] = [];
  const configs: Array<Record<string, PlayPhaseRegionPrice>> = current.phases.map(() => ({}));
  const notAdded = new Map<string, string>();
  for (let i = 0; i < current.phases.length; i++) {
    const phase = current.phases[i];
    const rule = rules[i];
    const label = `Phase ${i + 1} (${describePlayPhase(phase)})`;
    const covers = playPhaseEditRegions(current, rule, addRegions);
    const missing = addRegions.filter((r) => !covers.includes(r));
    if (missing.length) {
      return refuse('NO_PRICES', `${label} ${rule.type === 'keep' ? 'keeps its prices, so it has' : 'gives'} no price for the added region${missing.length > 1 ? 's' : ''} ${missing.join(', ')}: every phase needs one`);
    }
    if (rule.type === 'keep') continue;
    const outside = covers.filter((r) => !allowed.has(r));
    if (outside.length) return refuse('MISSING_SETTINGS', `${label} prices ${outside.join(', ')}, which ${outside.length > 1 ? "aren't regions" : "isn't a region"} of the offer (add ${outside.length > 1 ? 'them' : 'it'} to the offer first)`);
    if (freePhase(phase) !== (rule.type === 'free')) {
      return refuse('UNSUPPORTED_PRICING', freePhase(phase) ? `${label} is free (a free trial) and stays free; only its regions can be added` : `${label} is priced; making it free changes the offer's terms (create a new offer with a free trial)`);
    }
    const problem = playPricingProblem(rule, phase, input.billingPeriod);
    if (problem) return refuse('UNSUPPORTED_PRICING', `${label}: ${problem}`);
    const phaseRows = derivePlayPhasePrices({
      pricing: rule,
      phase,
      billingPeriod: input.billingPeriod,
      base,
      territories: covers,
      ...(input.snapped?.[i] ? { snapped: input.snapped[i] } : {}),
      ...(input.deviationThreshold ? { deviationThreshold: input.deviationThreshold } : {}),
      ...(input.conversionRates ? { conversionRates: input.conversionRates } : {}),
      ...(rule.type === 'strategy' ? { now: new Date(now), ...(input.storeRates ? { storeRates: input.storeRates } : {}) } : {}),
    });
    if (rule.type === 'strategy') {
      const computed = playStrategyTargets({ pricing: rule, base, territories: covers, now: new Date(now), ...(input.storeRates ? { storeRates: input.storeRates } : {}) });
      if (computed) {
        entry.warnings.push(...describeStrategyOffer(rule, computed, 'google').map((w) => (current.phases.length > 1 ? `${label}: ${w}` : w)));
        // One preview per entry: the first strategy phase's (each phase's own warnings name it)
        entry.strategy ??= {
          strategy: rule.strategy,
          base: rule.base,
          filled: computed.filled,
          pppPastLimit: computed.pppPastLimit,
          needsStoreRates: computed.needsStoreRates,
          referenceData: computed.referenceData,
          territories: computed.details,
          phase: i + 1,
        };
      }
    }
    for (const row of phaseRows) {
      row.phase = i + 1;
      rows.push(row);
      const prefix = current.phases.length > 1 ? `${row.region} (phase ${i + 1})` : row.region;
      for (const f of row.flags) if (f.severity === 'warning') entry.warnings.push(`${prefix}: ${f.message}`);
      if (row.ok) {
        configs[i][row.region] = row.config!;
      } else {
        const detail = row.flags.filter((f) => f.severity === 'error').map((f) => f.message).join('; ');
        skipped.push({ product, territory: row.region, offerKey: edit.key, reason: skipReason(row), detail });
        if (addRegions.includes(row.region)) notAdded.set(row.region, `phase ${i + 1}: ${detail}`);
        else entry.warnings.push(`${prefix}: keeps its current price; ${detail}`);
      }
    }
    if (rule.type === 'percentOfCurrent' || rule.type === 'strategy') {
      entry.warnings.push(`${label}: Play has no price ladder; each target is made a valid price with Play's own price conversion (convertRegionPrices).`);
    }
    if (rule.type === 'play.relativeDiscount' && compareDecimal(normalizeDecimal(rule.fraction), '0.5') !== 0) {
      entry.warnings.push(
        `${label}: relativeDiscount ${normalizeDecimal(rule.fraction)} is sent as the share taken off (${trimPercent(rule.fraction)}% off), as the Android Publisher reference describes it. Not yet confirmed on a test app: check the offer price in Play Console after applying.`
      );
    }
    if (rule.type === 'play.absoluteDiscount' || rule.type === 'play.relativeDiscount') {
      entry.warnings.push(`${label}: Play works out discounted prices itself; the offer prices shown are estimates (rounded to the currency unit).`);
    }
  }
  for (const [region, why] of notAdded) entry.warnings.push(`${region}: not added to the offer, as no price could be set (${why})`);
  const added = addRegions.filter((r) => !notAdded.has(r));
  const availability = Object.fromEntries(added.map((r) => [r, { newSubscriberAvailability: base.territories[r]?.availability !== 'NO_NEW_SUBSCRIBERS' }]));
  const closed = added.filter((r) => !availability[r].newSubscriberAvailability);
  if (closed.length) entry.warnings.push(`${closed.join(', ')}: the base plan is closed to new subscribers there, so the offer is too (it follows the base plan)`);
  const merged: PlayOfferState = withPlayOfferTimes(
    {
      ...current,
      phases: current.phases.map((p, i) => ({
        ...p,
        regions: { ...p.regions, ...Object.fromEntries(Object.entries(configs[i]).filter(([r]) => !notAdded.has(r))) },
      })),
      targeting: edit.targeting ?? current.targeting,
      tags,
      regions: { ...availability, ...current.regions },
    },
    edit
  );
  const result = planExistingPlayOffer({
    entry,
    product,
    current,
    merged,
    rows,
    priced: [...new Set(rows.filter((r) => r.ok).map((r) => r.region))],
    regionsVersion: input.regionsVersion,
    base,
    allowTagRemoval: edit.allowTagRemoval === true,
    skipped,
    now,
    hints: {
      tagRemoval: (removed) =>
        `This edit removes tag${removed.length > 1 ? 's' : ''} ${removed.join(', ')} from the Play offer "${edit.key}". Tags tell the app how to treat the offer (e.g. whether a paywall may show it), so PricingKit doesn't drop them silently: confirm removing ${removed.length > 1 ? 'them' : 'it'} (allowTagRemoval), or keep ${removed.length > 1 ? 'them' : 'it'}.`,
      currencyFix: (regions) =>
        `Re-price ${regions.join(', ')} in this edit (a rule for every phase that has an old-currency price there), so the offer gets a price in the new currency (converted from the base price), or re-price the base plan in it first.`,
    },
  });
  if (result.op && rows.length === 0 && result.op.kind === 'updateOffer') {
    // Only tags, eligibility or times change: say so, since the preview has no price rows
    entry.warnings.push('No prices change; every region keeps its offer price.');
  }
  return finish(result.op);
}
