// The pricing strategies and roundings a plan file can name. A leaf module so
// spec.ts (base prices) and offers.ts (offer pricing) share one list without
// importing each other (offers -> spec -> changeset -> offers would be a cycle).

import { compareDecimal, isDecimalString } from './decimal';

/**
 * Strategies a spec or offer can name: the price-parity indexes (ppp = GDP PPP,
 * ppp-household = household consumption PPP), plain conversion, and "custom"
 * (a per-territory multiplier table)
 */
export const SPEC_STRATEGIES = ['ppp', 'ppp-household', 'bigmac', 'netflix', 'direct', 'custom'] as const;
export type SpecStrategy = (typeof SPEC_STRATEGIES)[number];
/** Rounding before snapping (rounding.ts); "nearest-tier" needs a tier ladder, which snapping to store prices replaces */
export const SPEC_ROUNDINGS = ['none', 'nearest-99', 'round-up', 'nearest-x9', 'round-up-x9'] as const;
export type SpecRounding = (typeof SPEC_ROUNDINGS)[number];

/**
 * Bounds of a strategy target (spec or offer rule). The strategy maths runs in
 * floating point, so inputs are kept within plausible ranges (PRI-272):
 * `base.amount` at most the bulk route's fixed-price limit, exchange rates
 * (units per USD) within [0.000001, 1e9] (real currencies sit well inside).
 */
export const MAX_STRATEGY_BASE = '1000000000';
export const STRATEGY_EXCHANGE_RATE_RANGE = ['0.000001', '1000000000'] as const;
/**
 * Largest price a strategy may give (in the territory's currency): beyond it a
 * float no longer holds the minor units (and from 1e21 prints in exponent
 * notation), so `specTargets` skips the territory with a reason instead.
 */
export const MAX_STRATEGY_TARGET = 1e15;

/** Schema checks for the bounds above (callers pass a normalised decimal string) */
export const strategyBaseInRange = (v: string) => !isDecimalString(v) || compareDecimal(v, MAX_STRATEGY_BASE) <= 0;
export const STRATEGY_BASE_MESSAGE = `must be at most ${MAX_STRATEGY_BASE}`;
export const strategyExchangeRateInRange = (v: string) =>
  !isDecimalString(v) || (compareDecimal(v, STRATEGY_EXCHANGE_RATE_RANGE[0]) >= 0 && compareDecimal(v, STRATEGY_EXCHANGE_RATE_RANGE[1]) <= 0);
export const STRATEGY_EXCHANGE_RATE_MESSAGE = `must be from ${STRATEGY_EXCHANGE_RATE_RANGE[0]} to ${STRATEGY_EXCHANGE_RATE_RANGE[1]} units per USD`;
