// Offer price derivation ("X% of each territory's own price, snapped to that
// territory's valid price points"), used by offer plans, previews and sync.
// Pure: callers pass in the base prices and price-point ladders they read.

import {
  compareDecimal,
  divideDecimal,
  isDecimalString,
  multiplyDecimal,
  normalizeDecimal,
  subtractDecimal,
  type Decimal,
} from './decimal';
import type { ProductPriceState } from './model';
import {
  durationRatio,
  type BillingPeriod,
  type OfferDuration,
  type OfferMode,
  type PercentOfCurrentRule,
} from './offers';
import { roundOfferAmount } from './rounding';
import { snapToPricePoints, type PricePointCandidate, type SnapMode } from './snap';

export const DEFAULT_OFFER_DEVIATION_THRESHOLD = '0.05';
/** Fraction digits kept for an unsnapped target (e.g. 1/12 of a price) */
const TARGET_SCALE = 6;

/** One territory's valid price points for the subscription */
export interface PriceLadder {
  /** ISO 4217; when given it must match the territory's base currency */
  currency?: string;
  points: PricePointCandidate[];
}

export type OfferFlagCode =
  | 'NO_CURRENT_PRICE'
  | 'CURRENT_PRICE_UNREADABLE'
  | 'NO_PRICE_LADDER'
  | 'CURRENCY_MISMATCH'
  | 'NEAREST_PRICE_POINT'
  | 'NOT_BELOW_CURRENT'
  | 'SPAN_NOT_COMPARABLE'
  | 'DEVIATION_ABOVE_THRESHOLD';

export interface OfferFlag {
  code: OfferFlagCode;
  /** error: no usable offer price for this territory; warning: usable, but look at it (e.g. NEAREST_PRICE_POINT: the rule's snap side had no point) */
  severity: 'error' | 'warning';
  message: string;
}

/** One preview row: what the rule gives in one territory */
export interface OfferPreviewRow {
  /** alpha-2 */
  territory: string;
  currency: string;
  /** The territory's current base price */
  currentPrice: Decimal | null;
  currentPricePointId?: string;
  /**
   * The base price over the time one offer charge covers (current x duration
   * ratio); the offer must stay below it. null when the spans can't be
   * compared exactly (weeks vs months), which is flagged SPAN_NOT_COMPARABLE.
   */
  fullPriceEquivalent: Decimal | null;
  /** Unsnapped target */
  exactTarget: Decimal | null;
  /** The target after the rule's rounding (only when it names one other than "none"); snapping and deviation use it */
  roundedTarget?: Decimal;
  /** The price point the target snapped to */
  snappedPrice: Decimal | null;
  pricePointId?: string;
  /** snappedPrice - exactTarget */
  deviation: Decimal | null;
  /** |deviation| / exactTarget, 4 decimal places ("0.0125" = 1.25%) */
  deviationRatio: Decimal | null;
  /** Developer proceeds of the snapped point, when the store reports them */
  proceeds?: Decimal;
  flags: OfferFlag[];
  /** True when there is an offer price to use (no error flags; warnings allowed) */
  ok: boolean;
}

export interface OfferDerivationInput {
  rule: PercentOfCurrentRule;
  offer: { mode: OfferMode; duration: OfferDuration };
  /** The subscription's billing period */
  billingPeriod: BillingPeriod;
  /** Current base prices (alpha-2 keyed) */
  base: ProductPriceState;
  /** Valid price points per alpha-2 territory */
  ladders: Record<string, PriceLadder>;
  /** Territories to derive; 'all' = every territory in `base` (default) */
  territories?: 'all' | string[];
  /** Flag a snapped price further than this fraction from its target (default "0.05" = 5%) */
  deviationThreshold?: Decimal;
}

export interface OfferDerivation {
  rule: PercentOfCurrentRule;
  /** Exact factor applied to each current price: percent / 100 x duration ratio */
  multiplier: { percent: Decimal; numerator: number; denominator: number };
  deviationThreshold: Decimal;
  rows: OfferPreviewRow[];
  summary: { territories: number; ok: number; errors: number; warnings: number };
}

/** Most fraction digits a percent may have ("12.3456"), so targets stay exact fractions of the price */
export const MAX_PERCENT_SCALE = 4;

export class OfferRuleError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'OfferRuleError';
  }
}

/**
 * Refuse an offer whose price can't be derived from a percent-of-current
 * rule (free trial, unknown mode or duration, weeks against months, bad
 * percent) before anything else is read. Returns the exact multiplier.
 */
export function assertDerivableOffer(
  rule: PercentOfCurrentRule,
  offer: { mode: OfferMode | null; duration: OfferDuration | null },
  billingPeriod: BillingPeriod
): { numerator: number; denominator: number } {
  if (offer.mode === null) throw new OfferRuleError('The offer mode is unknown; its price rule cannot be checked');
  if (offer.duration === null) throw new OfferRuleError('The offer duration is unknown; its price rule cannot be checked');
  if (offer.mode === 'FREE_TRIAL') throw new OfferRuleError('A free trial has no price to derive');
  if (
    !isDecimalString(rule.percent) ||
    compareDecimal(rule.percent, '0') <= 0 ||
    compareDecimal(rule.percent, '100') >= 0 ||
    (normalizeDecimal(rule.percent).split('.')[1]?.length ?? 0) > MAX_PERCENT_SCALE
  ) {
    throw new OfferRuleError(`percent must be above 0 and below 100, with at most ${MAX_PERCENT_SCALE} decimals (got ${JSON.stringify(rule.percent)})`);
  }
  return offerMultiplier(rule, offer.duration, billingPeriod);
}

/** The basis a rule defaults to: a pay-up-front offer is priced for its whole duration */
export function defaultOfferBasis(mode: OfferMode | null): PercentOfCurrentRule['basis'] {
  return mode === 'PAY_UP_FRONT' ? 'totalOverDuration' : 'perPeriod';
}

/**
 * The exact factor for a rule: totalOverDuration multiplies by
 * offerDuration / billingPeriod (1-year offer on a monthly plan: 12; on an
 * annual plan: 1). perPeriod uses the current price as is.
 */
export function offerMultiplier(
  rule: PercentOfCurrentRule,
  duration: OfferDuration,
  billingPeriod: BillingPeriod
): { numerator: number; denominator: number } {
  if (rule.basis === 'perPeriod') return { numerator: 1, denominator: 1 };
  const ratio = durationRatio(duration, billingPeriod);
  if (!ratio) {
    throw new OfferRuleError(
      `A ${duration} offer on a ${billingPeriod} subscription has no exact duration ratio (weeks and months don't convert); use basis perPeriod`
    );
  }
  return ratio;
}

function flag(code: OfferFlagCode, severity: OfferFlag['severity'], message: string): OfferFlag {
  return { code, severity, message };
}

function emptyRow(territory: string, currency: string): OfferPreviewRow {
  return {
    territory,
    currency,
    currentPrice: null,
    fullPriceEquivalent: null,
    exactTarget: null,
    snappedPrice: null,
    deviation: null,
    deviationRatio: null,
    flags: [],
    ok: false,
  };
}

interface SnapContext {
  /** The exact target is N / D (D a positive integer string) */
  N: Decimal;
  D: string;
  ladder: PriceLadder | undefined;
  snap: SnapMode;
  spanRatio: { numerator: number; denominator: number } | undefined;
  /** The territory's current base price */
  current: Decimal;
  threshold: Decimal;
  offer: { mode: OfferMode | null; duration: OfferDuration };
  billingPeriod: BillingPeriod;
}

/**
 * Snap one territory's exact target to its ladder and apply the offer rules:
 * NEAREST_PRICE_POINT when the snap side has no point, NOT_BELOW_CURRENT (the
 * highest point below the current price over the same span, never a skip:
 * PRI-206), SPAN_NOT_COMPARABLE and DEVIATION_ABOVE_THRESHOLD. `row` carries
 * territory, currency, currentPrice and exactTarget already.
 */
function snapOfferTarget(row: OfferPreviewRow, ctx: SnapContext): OfferPreviewRow {
  const { N, D, ladder, spanRatio, current, threshold, offer, billingPeriod } = ctx;
  const territory = row.territory;
  const rule = { snap: ctx.snap };
  if (!ladder || ladder.points.length === 0) {
    row.flags.push(flag('NO_PRICE_LADDER', 'error', `No price points for ${territory}`));
    return row;
  }
  if (ladder.currency && ladder.currency !== row.currency) {
    row.flags.push(flag('CURRENCY_MISMATCH', 'error', `${territory} price points are in ${ladder.currency}, the base price is in ${row.currency}`));
    return row;
  }
  // Snap in units of 1/D so the comparison with the target is exact (no rounded midpoints)
  const points = ladder.points
    .filter((p) => isDecimalString(p.customerPrice))
    .map((p) => {
      const customerPrice = normalizeDecimal(p.customerPrice);
      return { original: { ...p, customerPrice }, id: p.id, customerPrice: multiplyDecimal(customerPrice, D) };
    });
  // No point on the rule's side of the target (floor below the lowest point, ceil above the
  // highest): use the nearest point the store has and say so, never skip the territory.
  let snapped = snapToPricePoints(N, points, rule.snap);
  const usedNearest = !snapped;
  if (!snapped) snapped = snapToPricePoints(N, points, 'nearest');
  if (!snapped) {
    row.flags.push(flag('NO_PRICE_LADDER', 'error', `No readable price points for ${territory}`));
    return row;
  }
  // An offer must be below the current price over the same span (point x den < current x num).
  // When the snapped point isn't, use the highest point that is; when none is, keep the
  // snapped point. Either way warn and price the territory (board decision, PRI-206).
  let notBelow: { snappedTo: Decimal; replaced: boolean } | null = null;
  if (spanRatio) {
    const isBelow = (price: Decimal) => compareDecimal(multiplyDecimal(price, String(spanRatio.denominator)), multiplyDecimal(current, String(spanRatio.numerator))) < 0;
    if (!isBelow(snapped.point.original.customerPrice)) {
      const highest = points
        .filter((p) => isBelow(p.original.customerPrice))
        .reduce<(typeof points)[number] | undefined>((best, p) => (!best || compareDecimal(p.customerPrice, best.customerPrice) > 0 ? p : best), undefined);
      const below = highest && snapToPricePoints(N, [highest], 'nearest');
      notBelow = { snappedTo: snapped.point.original.customerPrice, replaced: below !== undefined };
      if (below) snapped = below;
    }
  }
  const point = snapped.point.original;
  row.snappedPrice = point.customerPrice;
  if (point.id) row.pricePointId = point.id;
  if (point.proceeds && isDecimalString(point.proceeds)) row.proceeds = normalizeDecimal(point.proceeds);
  const scaledDeviation = subtractDecimal(snapped.point.customerPrice, N);
  row.deviation = divideDecimal(scaledDeviation, D, TARGET_SCALE);
  row.deviationRatio = snapped.deviationRatio; // |point x D - N| / N, exact up to its 4 places
  if (usedNearest && !notBelow?.replaced) {
    const side = rule.snap === 'floor' ? 'at or below' : 'at or above';
    row.flags.push(
      flag(
        'NEAREST_PRICE_POINT',
        'warning',
        `No price point ${side} the target ${row.exactTarget} ${row.currency}; used the nearest one, ${row.snappedPrice} (${row.deviation} from the target, ratio ${row.deviationRatio})`
      )
    );
  }

  if (!spanRatio) {
    row.flags.push(
      flag('SPAN_NOT_COMPARABLE', 'warning', `Can't compare a ${offer.duration} offer with the ${billingPeriod} price over the same span; check it is below the current price by hand`)
    );
  } else if (notBelow) {
    const snappedText = `The ${usedNearest ? 'nearest' : rule.snap} price point for the target ${row.exactTarget} ${row.currency}, ${notBelow.snappedTo}, is not below the current price over the same time (${row.fullPriceEquivalent})`;
    row.flags.push(
      flag(
        'NOT_BELOW_CURRENT',
        'warning',
        notBelow.replaced
          ? `${snappedText}; used ${row.snappedPrice} ${row.currency}, the highest price point below it`
          : `${snappedText}, and no price point is; used ${row.snappedPrice} ${row.currency}`
      )
    );
  }
  if (compareDecimal(snapped.deviationRatio, threshold) > 0) {
    row.flags.push(
      flag('DEVIATION_ABOVE_THRESHOLD', 'warning', `Snapped price ${row.snappedPrice} is ${snapped.deviationRatio} away from the target ${row.exactTarget} (threshold ${threshold})`)
    );
  }
  row.ok = !row.flags.some((f) => f.severity === 'error');
  return row;
}

/**
 * Derive a percent-of-current offer's price in every territory. Each
 * territory uses its own current price and its own price points; nothing is
 * converted between currencies.
 */
export function deriveOfferPrices(input: OfferDerivationInput): OfferDerivation {
  const { rule, offer, billingPeriod, base, ladders } = input;
  const multiplier = assertDerivableOffer(rule, offer, billingPeriod);
  const threshold = normalizeDecimal(input.deviationThreshold ?? DEFAULT_OFFER_DEVIATION_THRESHOLD);
  // The time one offer charge covers, compared with the billing period, for the "below current" check.
  // Weeks against months have no exact ratio: the check is skipped and flagged, never assumed 1:1.
  const spanRatio = durationRatio(offer.duration, billingPeriod);
  const percent = normalizeDecimal(rule.percent);
  // target = current x percent x numerator / (100 x denominator), kept as the exact fraction N / D
  const D = String(100 * multiplier.denominator);

  const territories = input.territories === undefined || input.territories === 'all' ? Object.keys(base.territories).sort() : [...new Set(input.territories)].sort();

  const rows = territories.map((territory): OfferPreviewRow => {
    const state = base.territories[territory];
    const row = emptyRow(territory, state?.currency ?? ladders[territory]?.currency ?? '');
    if (!state) {
      row.flags.push(flag('NO_CURRENT_PRICE', 'error', `${territory} has no base price`));
      return row;
    }
    if (state.problems?.current) {
      row.flags.push(flag('CURRENT_PRICE_UNREADABLE', 'error', `${territory} current price can't be read: ${state.problems.current}`));
      return row;
    }
    if (!state.current) {
      row.flags.push(flag('NO_CURRENT_PRICE', 'error', `${territory} has no current price`));
      return row;
    }

    const current = normalizeDecimal(state.current.amount);
    row.currency = state.current.currency;
    row.currentPrice = current;
    if (state.current.pricePointId) row.currentPricePointId = state.current.pricePointId;
    if (spanRatio) {
      row.fullPriceEquivalent = divideDecimal(multiplyDecimal(current, String(spanRatio.numerator)), String(spanRatio.denominator), TARGET_SCALE);
    }
    const N = multiplyDecimal(multiplyDecimal(current, percent), String(multiplier.numerator));
    // Shown rounded to 6 places; snapping and deviation use the exact fraction N / D
    row.exactTarget = divideDecimal(N, D, TARGET_SCALE);
    // Optional rounding (PRI-257) moves the target to a price ending before it snaps; absent or "none": snap only
    if (rule.rounding && rule.rounding !== 'none') {
      row.roundedTarget = roundOfferAmount(row.exactTarget, rule.rounding, row.currency);
      return snapOfferTarget(row, { N: row.roundedTarget, D: '1', ladder: ladders[territory], snap: rule.snap, spanRatio, current, threshold, offer, billingPeriod });
    }
    return snapOfferTarget(row, { N, D, ladder: ladders[territory], snap: rule.snap, spanRatio, current, threshold, offer, billingPeriod });
  });

  return {
    rule: { ...rule, percent },
    multiplier: { percent, ...multiplier },
    deviationThreshold: threshold,
    rows,
    summary: {
      territories: rows.length,
      ok: rows.filter((r) => r.ok).length,
      errors: rows.filter((r) => !r.ok).length,
      warnings: rows.filter((r) => r.flags.some((f) => f.severity === 'warning')).length,
    },
  };
}

export interface OfferTargetDerivationInput {
  /** Unsnapped offer price per alpha-2 territory (e.g. strategyOfferTargets), in the offer's own unit */
  targets: Record<string, { currency: string; amount: Decimal }>;
  snap: SnapMode;
  offer: { mode: OfferMode | null; duration: OfferDuration };
  billingPeriod: BillingPeriod;
  /** Current base prices (alpha-2 keyed), for the below-current check */
  base: ProductPriceState;
  ladders: Record<string, PriceLadder>;
  deviationThreshold?: Decimal;
}

export interface OfferTargetDerivation {
  deviationThreshold: Decimal;
  rows: OfferPreviewRow[];
  summary: OfferDerivation['summary'];
}

/**
 * Snap given per-territory targets (a strategy's, PRI-257) to each territory's
 * ladder under the same offer rules as percent-of-current: NEAREST_PRICE_POINT,
 * NOT_BELOW_CURRENT (never a skip), SPAN_NOT_COMPARABLE, deviation. One row
 * per target; territories without a target are the caller's to report.
 */
export function deriveOfferPricesFromTargets(input: OfferTargetDerivationInput): OfferTargetDerivation {
  const { offer, billingPeriod, base, ladders } = input;
  const threshold = normalizeDecimal(input.deviationThreshold ?? DEFAULT_OFFER_DEVIATION_THRESHOLD);
  const spanRatio = durationRatio(offer.duration, billingPeriod);
  const rows = Object.keys(input.targets)
    .sort()
    .map((territory): OfferPreviewRow => {
      const target = input.targets[territory];
      const state = base.territories[territory];
      const row = emptyRow(territory, target.currency);
      if (!state) {
        row.flags.push(flag('NO_CURRENT_PRICE', 'error', `${territory} has no base price`));
        return row;
      }
      if (state.problems?.current) {
        row.flags.push(flag('CURRENT_PRICE_UNREADABLE', 'error', `${territory} current price can't be read: ${state.problems.current}`));
        return row;
      }
      if (!state.current) {
        row.flags.push(flag('NO_CURRENT_PRICE', 'error', `${territory} has no current price`));
        return row;
      }
      const current = normalizeDecimal(state.current.amount);
      row.currentPrice = current;
      if (state.current.pricePointId) row.currentPricePointId = state.current.pricePointId;
      if (spanRatio) row.fullPriceEquivalent = divideDecimal(multiplyDecimal(current, String(spanRatio.numerator)), String(spanRatio.denominator), TARGET_SCALE);
      const N = normalizeDecimal(target.amount);
      row.exactTarget = N;
      if (target.currency !== state.current.currency) {
        row.flags.push(flag('CURRENCY_MISMATCH', 'error', `${territory} target is in ${target.currency}, the base price is in ${state.current.currency}`));
        return row;
      }
      return snapOfferTarget(row, { N, D: '1', ladder: ladders[territory], snap: input.snap, spanRatio, current, threshold, offer, billingPeriod });
    });
  return {
    deviationThreshold: threshold,
    rows,
    summary: {
      territories: rows.length,
      ok: rows.filter((r) => r.ok).length,
      errors: rows.filter((r) => !r.ok).length,
      warnings: rows.filter((r) => r.flags.some((f) => f.severity === 'warning')).length,
    },
  };
}
