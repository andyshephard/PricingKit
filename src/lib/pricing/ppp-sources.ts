// Which live PPP figure each region uses.
//
// Order per region: IMF WEO implied PPP conversion rate (PPPEX, has a
// current-year estimate) -> World Bank PA.NUS.PPP (usually 1-2 years behind)
// -> nothing here, and the caller uses the static PRICING_INDEX. The first
// source with a figure wins, whatever its year; the stale-PPP policy
// (freshness.ts) is then applied to that figure by its year. Both figures are
// national currency per international dollar.
// Framework-free: no network.

export type LivePppSource = 'imf-weo' | 'world-bank';

export interface LivePppFigure {
  /** National currency per international dollar (or per `currency`) */
  factor: number;
  /** The figure's currency when it isn't the region's local currency (e.g. IMF figures in US dollars) */
  currency?: string;
  year: number;
  source: LivePppSource;
}

export interface LivePppSet {
  source: LivePppSource;
  /** Region -> figure; a region without a usable figure is simply absent */
  figures: Record<string, { factor: number; year: number; currency?: string }>;
}

/** Live PPP source order: the first set with a figure for a region wins */
export const LIVE_PPP_SOURCE_ORDER: readonly LivePppSource[] = ['imf-weo', 'world-bank'];

const usable = (f: { factor: number; year: number } | undefined): f is { factor: number; year: number } =>
  f !== undefined && Number.isFinite(f.factor) && f.factor > 0 && Number.isInteger(f.year);

/**
 * One figure per region from the sets available (a failed source is simply
 * not passed), in LIVE_PPP_SOURCE_ORDER whatever order they are given in.
 */
export function chooseLivePppFigures(sets: LivePppSet[]): Record<string, LivePppFigure> {
  const ordered = [...sets].sort((a, b) => LIVE_PPP_SOURCE_ORDER.indexOf(a.source) - LIVE_PPP_SOURCE_ORDER.indexOf(b.source));
  const chosen: Record<string, LivePppFigure> = {};
  for (const set of ordered) {
    for (const [region, figure] of Object.entries(set.figures)) {
      if (Object.hasOwn(chosen, region) || !usable(figure)) continue;
      chosen[region] = { factor: figure.factor, year: figure.year, source: set.source, ...(figure.currency ? { currency: figure.currency } : {}) };
    }
  }
  return chosen;
}
