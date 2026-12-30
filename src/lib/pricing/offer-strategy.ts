// Strategy pricing for offers (board decision 2026-12-30, PRI-257): the same
// index strategies, custom multipliers and rounding as base prices. One pure
// step shared by every offer kind (App Store subscription offers, Play offer
// phases, in-app purchase offers): it spreads the offer's base-territory price
// to each territory exactly as a pricingkit.spec strategy target does
// (specTargets -> calculateRegionalPrice, each territory's live currency, the
// PRI-197 rate chain, PPP fill for custom-table gaps, PPP staleness policy) and
// returns unsnapped targets. Snapping and the offer rules (NOT_BELOW_CURRENT,
// NEAREST_PRICE_POINT, deviation, Play price ranges) stay with the caller.

import type { PlanSkip } from './changeset';
import type { Decimal } from './decimal';
import { strategyReferenceData, type ReferenceDataId } from './freshness';
import type { ProductPriceState } from './model';
import type { StrategyOfferRule } from './offers';
import { specTargets, type SpecTargetResult, type StrategyTargetDetail, type StrategyTargets } from './spec';
import type { StoreExchangeRates } from './strategies';

export interface StrategyOfferTarget {
  currency: string;
  /** Unsnapped offer price in the territory's billing currency */
  amount: Decimal;
}

export interface StrategyOfferTargets {
  /** Keyed by alpha-2 territory */
  targets: Record<string, StrategyOfferTarget>;
  /** Territories that got no target, and why (no currency known, no rate in any source) */
  skipped: PlanSkip[];
  /** Per territory: suspect or stale index figure, PPP fill note, the rate source a currency used */
  warnings: Array<{ territory: string; message: string }>;
  /** custom: territories the table left out, priced with their PPP multiplier (shown in table units) */
  filled: Record<string, Decimal>;
  /** Territories priced with PPP data past the staleness policy (the plan marks the PPP freshness entry stale) */
  pppPastLimit: string[];
  /** Territories with no rate offline, priced only once the caller reads the store's conversion and asks again */
  needsStoreRates: string[];
  /** Reference data the targets used, for the plan's dataFreshness */
  referenceData: ReferenceDataId[];
  /** Per priced territory: multiplier relative to the base, its source, the exchange rate and its source (previews) */
  details: Record<string, StrategyTargetDetail>;
}

export interface StrategyOfferOptions {
  /** Territories to price (the offer's scope) */
  territories: string[];
  /** The plan's createdAt, for the PPP staleness policy */
  now?: Date;
  /** The store's own conversion (Play convertRegionPrices / Apple equalizations), when read */
  storeRates?: StoreExchangeRates;
}

/** The spec strategy target an offer strategy rule stands for (same fields, the offer's territories) */
export function strategyTargetsOf(rule: StrategyOfferRule, territories: string[]): StrategyTargets {
  return {
    type: 'strategy',
    strategy: rule.strategy,
    base: { ...rule.base },
    territories: [...territories],
    ...(rule.rounding ? { rounding: rule.rounding } : {}),
    ...(rule.multipliers ? { multipliers: rule.multipliers } : {}),
    ...(rule.pppStaleness ? { pppStaleness: rule.pppStaleness } : {}),
    ...(rule.exchangeRates ? { exchangeRates: rule.exchangeRates } : {}),
    ...(rule.exchangeRatesAsOf ? { exchangeRatesAsOf: rule.exchangeRatesAsOf } : {}),
  };
}

/**
 * Unsnapped offer targets for a strategy rule against the base product's
 * state (`state`: the subscription / base plan / one-time product the offer
 * belongs to; each territory's `currency` is its live billing currency).
 */
export function strategyOfferTargets(rule: StrategyOfferRule, state: ProductPriceState, options: StrategyOfferOptions): StrategyOfferTargets {
  const t = strategyTargetsOf(rule, options.territories);
  const result: SpecTargetResult = specTargets({ product: state.product, targets: t }, state, {
    ...(options.now ? { now: options.now } : {}),
    ...(options.storeRates ? { storeRates: options.storeRates } : {}),
    details: true,
  });
  const filled = result.filled ?? {};
  return {
    targets: result.targets,
    skipped: result.skipped,
    warnings: result.warnings ?? [],
    filled,
    pppPastLimit: result.pppPastLimit ?? [],
    needsStoreRates: result.needsStoreRates ?? [],
    referenceData: strategyOfferReferenceData(rule, state, Object.keys(filled).length > 0),
    details: result.details ?? {},
  };
}

/** What a strategy rule's prices rest on: the index, the PPP fills, the spec's or the fallback rates */
export function strategyOfferReferenceData(rule: StrategyOfferRule, state: ProductPriceState, usedPppFill: boolean): ReferenceDataId[] {
  const ids = new Set<ReferenceDataId>(strategyReferenceData(rule.strategy));
  if (usedPppFill) ids.add('ppp');
  if (rule.exchangeRates) ids.add('exchangeRates');
  // Any currency the rule gives no rate for is converted with the built-in fallback rates (as specFreshness)
  const currencies = new Set(Object.values(state.territories).map((s) => s.currency).filter((c) => c && c !== 'USD'));
  if (rule.base.currency && rule.base.currency !== 'USD') currencies.add(rule.base.currency);
  if ([...currencies].some((c) => !rule.exchangeRates?.[c])) ids.add('fallbackExchangeRates');
  return [...ids].sort();
}

const STRATEGY_SOURCES: Record<StrategyOfferRule['strategy'], string> = {
  ppp: 'PPP index',
  'ppp-household': 'household consumption PPP index',
  bigmac: 'Big Mac index',
  netflix: 'Netflix index',
  direct: 'exchange rates only (no index)',
  custom: 'the custom multiplier table',
};

/**
 * Plan warnings that say how a strategy offer was priced, for the review and
 * `pricingkit diff` (planner notes, not covered by the hash): the strategy,
 * its base price, the multiplier source and rounding, and the territories a
 * custom table left out (priced with their PPP multiplier, never 1.0).
 */
export function describeStrategyOffer(rule: StrategyOfferRule, computed: Pick<StrategyOfferTargets, 'filled'>, platform: 'apple' | 'google'): string[] {
  const rounding = rule.rounding ?? (platform === 'apple' ? 'none' : 'nearest-99');
  const base = `${rule.base.territory} ${rule.base.amount}${rule.base.currency ? ` ${rule.base.currency}` : ''}`;
  const lines = [
    `Priced by the ${rule.strategy} strategy from ${base} (multipliers: ${STRATEGY_SOURCES[rule.strategy]}; rounding ${rounding}${rule.exchangeRates ? `; the rule's exchange rates${rule.exchangeRatesAsOf ? ` of ${rule.exchangeRatesAsOf}` : ''}` : ''}), then snapped to each territory's store prices`,
  ];
  const fills = Object.entries(computed.filled).sort(([a], [b]) => a.localeCompare(b));
  if (fills.length > 0) {
    lines.push(`PPP fill (not in the custom table, priced with the PPP multiplier relative to ${rule.base.territory}): ${fills.map(([t, m]) => `${t} x${m}`).join(', ')}`);
  }
  return lines;
}
