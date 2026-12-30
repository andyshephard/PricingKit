// The pricing strategies and roundings a plan file can name. A leaf module so
// spec.ts (base prices) and offers.ts (offer pricing) share one list without
// importing each other (offers -> spec -> changeset -> offers would be a cycle).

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
