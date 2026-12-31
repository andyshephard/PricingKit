// Local tax factors from the stores' own figures (PRI-265, from GitHub PR #12
// by Persie0). Store customer prices include VAT/GST in most territories, US
// prices don't, so a strategy price that is "equivalent" in a VAT territory
// pays the developer less. The factor of a territory is its customer price
// over its tax-exclusive price, as the store reports it, relative to the US:
// - App Store: (customerPrice / proceeds) of a territory over the US one's,
//   from the equalizations of one price point. The commission cancels in the
//   ratio, so what is left is VAT/GST plus any levy Apple takes out of
//   proceeds in that territory.
// - Google Play: price / (price - taxAmount) from convertRegionPrices.
// Never a hand table, never capped or clamped (PRI-26): a factor outside
// LOCAL_TAX_WARNING_RANGE gets a warning and is still used. A territory with
// no figure is priced without the adjustment, with a warning (no skips).
// Framework-free.

/** Which store's figures the factors are */
export type LocalTaxSource = 'google-play' | 'app-store';

export interface LocalTaxFactors {
  store: LocalTaxSource;
  /** alpha-2 -> customer price over tax-exclusive price, US-relative (US = 1 on the App Store) */
  regions: Record<string, number>;
}

/**
 * The US-relative factors a territory is expected to fall in: no tax beyond
 * the US up to Hungary's 27% VAT plus room for levies. Outside it: a warning,
 * the factor is still used. (Range pending the board's answer on PRI-265.)
 */
export const LOCAL_TAX_WARNING_RANGE: readonly [number, number] = [1, 1.35];

export const LOCAL_TAX_SOURCE_LABEL: Record<LocalTaxSource, string> = {
  'google-play': "Google Play's tax figures",
  'app-store': "the App Store's proceeds",
};

function usable(value: number): boolean {
  return Number.isFinite(value) && value > 0;
}

/**
 * App Store factors from the equalizations of one price point (alpha-2
 * territories, the US point among them): each territory's customer price over
 * proceeds, divided by the US one's. No usable US point: none.
 */
export function taxFactorsFromEqualizedPrices(
  points: ReadonlyArray<{ territory: string; customerPrice?: string; proceeds?: string }>
): Record<string, number> {
  const ratio = (p: { customerPrice?: string; proceeds?: string } | undefined) => Number(p?.customerPrice) / Number(p?.proceeds);
  const us = ratio(points.find((p) => p.territory === 'US'));
  if (!usable(us)) return {};
  const out: Record<string, number> = {};
  for (const point of points) {
    const own = ratio(point);
    if (usable(own)) out[point.territory] = point.territory === 'US' ? 1 : own / us;
  }
  return out;
}

/** The factors a store read carried (StoreExchangeRates / LiveRegions `taxFactors`), as LocalTaxFactors; none when empty */
export function localTaxFactors(read: { store: LocalTaxSource; taxFactors?: Record<string, number> } | undefined): LocalTaxFactors | undefined {
  if (!read?.taxFactors || Object.keys(read.taxFactors).length === 0) return undefined;
  return { store: read.store, regions: { ...read.taxFactors } };
}

/** A Play region's factor from a converted price and its tax (both in the price currency); none when unusable */
export function playTaxFactor(price: number, tax: number): number | undefined {
  if (!usable(price) || !Number.isFinite(tax) || tax < 0 || tax >= price) return undefined;
  return price / (price - tax);
}

export interface LocalTaxAdjustment {
  /** The factor applied to the price: the territory's over the base territory's; absent when not adjusted */
  factor?: number;
  /** The territory's own US-relative factor, when there is one */
  territoryFactor?: number;
  source: LocalTaxSource;
  warnings: string[];
}

function lookup(factors: LocalTaxFactors, codes: readonly string[]): number | undefined {
  for (const code of codes) {
    const value = factors.regions[code];
    if (value !== undefined && usable(value)) return value;
  }
  return undefined;
}

/**
 * The adjustment for one territory relative to the base territory. Codes are
 * tried in order (pass the territory as given and its alpha-2). A territory or
 * base with no figure is not adjusted and gets a warning; a territory factor
 * outside LOCAL_TAX_WARNING_RANGE gets a warning and is used as it is.
 */
export function localTaxAdjustment(factors: LocalTaxFactors, territory: readonly string[], base: readonly string[]): LocalTaxAdjustment {
  const label = LOCAL_TAX_SOURCE_LABEL[factors.store];
  const name = territory[0];
  const own = lookup(factors, territory);
  const baseFactor = lookup(factors, base);
  const warnings: string[] = [];
  if (own === undefined) {
    warnings.push(`${name}: no tax figure in ${label}; priced without the local-tax adjustment`);
    return { source: factors.store, warnings };
  }
  const [low, high] = LOCAL_TAX_WARNING_RANGE;
  if (own < low || own > high) {
    warnings.push(`${name}: local tax factor ${own.toFixed(4)} from ${label} is outside ${low}-${high}; used as it is`);
  }
  if (baseFactor === undefined) {
    warnings.push(`${name}: no tax figure for the base territory ${base[0]} in ${label}; priced without the local-tax adjustment`);
    return { territoryFactor: own, source: factors.store, warnings };
  }
  return { factor: own / baseFactor, territoryFactor: own, source: factors.store, warnings };
}

/**
 * The factors to price a run with, checked against its base territory once:
 * a base with no figure prices every territory without the adjustment, with
 * one warning (named by the base territory), never a skip. `factors`
 * undefined means none were read.
 */
export function localTaxForBase(
  factors: LocalTaxFactors | undefined,
  store: LocalTaxSource,
  base: readonly string[]
): { localTax?: LocalTaxFactors; warning?: string } {
  const source = factors?.store ?? store;
  if (factors && lookup(factors, base) !== undefined) return { localTax: factors };
  const why = factors ? `no tax figure for it in ${LOCAL_TAX_SOURCE_LABEL[source]}` : `${LOCAL_TAX_SOURCE_LABEL[source]} couldn't be read`;
  return { warning: `${base[0]}: base territory, ${why}; every territory is priced without the local-tax adjustment` };
}
