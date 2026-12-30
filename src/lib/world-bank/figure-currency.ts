// The currency each World Bank PPP figure is in, when it isn't (or, for SL, ZW
// and BG before PRI-175, wasn't) the one LOCAL_CURRENCIES gives the region
// (src/lib/pricing/indexes/ppp.ts). Pinned here so the division doesn't depend
// on that table. Its own module (no fetch code) so /api/ppp and its tests use
// the real table.
import type { LivePppSet } from '@/lib/pricing';

/**
 * Region -> the currency /api/ppp divides the World Bank PA.NUS.PPP figure by
 * instead of LOCAL_CURRENCIES; `null` when no exchange rate matches the figure,
 * so the region keeps its static index entry. Checked against the World Bank
 * API on 2026-12-12 (most recent values, 2025, with PA.NUS.FCRF / PA.NUS.ATLS):
 * - LR: Liberia's national accounts are in US dollars (0.462; ATLS 1).
 * - SL: new leones (5.159; ATLS 22.66), not the old SLL (1000 old per new).
 * - ZW: ZiG (14.85; FCRF 26.60), not the defunct ZWL.
 * - BG: euros since Bulgaria's 2026 euro adoption (0.4057; ATLS 0.887 per USD), not BGN.
 * - SO: Somali shillings at the market rate (12,116; ATLS 30,103), while
 *   exchange-rate feeds quote the official rate (about 571): no rate to use.
 * - VE: the latest figure is from 2011, before two redenominations and years
 *   of hyperinflation: no rate (or CPI) makes it usable.
 * A new release or a currency change can add entries.
 */
export const WORLD_BANK_FIGURE_CURRENCY: Readonly<Record<string, string | null>> = {
  LR: 'USD',
  SL: 'SLE',
  ZW: 'ZWG',
  BG: 'EUR',
  SO: null,
  VE: null,
};

/**
 * The same for the household consumption figure (PA.NUS.PRVT.PP, the
 * ppp-household strategy), which is not always in the GDP figure's currency.
 * Checked against the World Bank API on 2026-12-30 (most recent values with
 * PA.NUS.ATLS for the same year):
 * - LR: US dollars (2025: 0.533; ATLS 1), as the GDP figure.
 * - SO: US dollars (2021: 0.399; ATLS 1), unlike the GDP figure: convertible.
 * - SL: new leones (2025: 6.93; ATLS 22.66).
 * - BG: euros (2025: 0.415; ATLS 0.887).
 * - ZW: the latest figure is 2021 (0.029; ATLS 0.045), in units no rate
 *   today matches (neither ZWL nor ZiG): no rate, the static entry (which
 *   is that same 2021 ratio) is used.
 * - VE: no figure; listed so a new one isn't divided by today's VES rate.
 * Every other region's figure is in its LOCAL_CURRENCIES currency.
 */
export const WORLD_BANK_HOUSEHOLD_FIGURE_CURRENCY: Readonly<Record<string, string | null>> = {
  LR: 'USD',
  SO: 'USD',
  SL: 'SLE',
  BG: 'EUR',
  ZW: null,
  VE: null,
};

/**
 * World Bank factors and years as a live PPP set: each region with a year,
 * its figure currency from `figureCurrency` (WORLD_BANK_FIGURE_CURRENCY for
 * GDP PPP, WORLD_BANK_HOUSEHOLD_FIGURE_CURRENCY for household PPP), unusable
 * ones (`null`) left out.
 */
export function worldBankLiveFigures(
  factors: Record<string, number>,
  years: Record<string, number>,
  figureCurrency: Readonly<Record<string, string | null>> = WORLD_BANK_FIGURE_CURRENCY
): LivePppSet['figures'] {
  const figures: LivePppSet['figures'] = {};
  for (const [region, factor] of Object.entries(factors)) {
    const year = Object.hasOwn(years, region) ? years[region] : undefined;
    if (year === undefined) continue;
    if (!Object.hasOwn(figureCurrency, region)) {
      figures[region] = { factor, year };
      continue;
    }
    const currency = figureCurrency[region];
    if (currency !== null) figures[region] = { factor, year, currency };
  }
  return figures;
}
