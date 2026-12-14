// The custom strategy's prices in the bulk modals, with the board's "no
// skips" rule: a territory the multiplier table leaves out is priced with its
// PPP multiplier relative to the base region (the PPP strategy's own source:
// pppFillMultiplier with the modal's PPP data), marked as filled in the
// preview and the review, and can be copied into the table to edit before
// review. Never a silent 1.0. Pure, so it is tested without a DOM.

import { fillMissingMultipliers, parseCsvRecords, relativeMultipliers } from '@/lib/pricing';
import { alpha2ToAlpha3, alpha3ToAlpha2 } from '@/lib/apple-connect/territories';

export const toAlpha2 = (code: string) => (code.length === 3 ? (alpha3ToAlpha2(code) ?? code) : code);

export interface CustomPricing {
  /** Region codes to price: every region given, once a table has been read; none before */
  regions: string[];
  /** Multiplier per region code (alpha-2 and alpha-3), relative to the base region; for calculateBulkPrices */
  relative: Record<string, number>;
  /** Regions the table left out, filled from PPP: alpha-2 -> multiplier in table units (display) */
  filled: Record<string, string>;
  /** The fills that are valid table entries (within [0.01, 10] in table units), for "Copy into the table" */
  copyable: Record<string, string>;
  /** The note shown on a filled region (preview tooltip, review), undefined for the others */
  fillNote: (code: string) => string | undefined;
}

/**
 * @param table the parsed table (alpha-2 -> multiplier), undefined while empty or invalid
 * @param regions the region codes the modal previews (alpha-2 or alpha-3)
 * @param pppRelative a region's PPP multiplier relative to the base region, called with the modal's own code
 */
export function customPricing(
  table: Record<string, string> | undefined,
  baseRegion: string,
  regions: string[],
  pppRelative: (code: string) => number
): CustomPricing {
  if (!table) return { regions: [], relative: {}, filled: {}, copyable: {}, fillNote: () => undefined };
  const base = toAlpha2(baseRegion);
  const codeFor = new Map(regions.map((code) => [toAlpha2(code), code]));
  const fills = fillMissingMultipliers(table, base, [...codeFor.keys()], (alpha2) => pppRelative(codeFor.get(alpha2) ?? alpha2));
  const relative: Record<string, number> = {};
  const set = (alpha2: string, m: number) => {
    relative[alpha2] = m;
    const alpha3 = alpha2ToAlpha3(alpha2);
    if (alpha3) relative[alpha3] = m;
  };
  for (const [alpha2, m] of Object.entries(relativeMultipliers(table, base))) set(alpha2, m);
  // Filled regions are priced with the unclamped PPP ratio; the table-unit value is for display and copying
  const filled: Record<string, string> = {};
  const copyable: Record<string, string> = {};
  for (const [alpha2, fill] of Object.entries(fills)) {
    set(alpha2, fill.relative);
    filled[alpha2] = fill.table;
    if (fill.copyable) copyable[alpha2] = fill.table;
  }
  const fillNote = (code: string) => {
    const alpha2 = toAlpha2(code);
    const m = filled[alpha2];
    if (m === undefined) return undefined;
    return `Not in your table: priced with its PPP multiplier (${m})${alpha2 in copyable ? '' : '; outside the table range 0.01 to 10, so it can\'t be copied into the table'}`;
  };
  return { regions, relative, filled, copyable, fillNote };
}

/** The table text with the filled regions appended (as "XX=0.1234" lines, or CSV rows), so they can be edited */
export function appendFilledToTable(text: string, filled: Record<string, string>): string {
  const entries = Object.entries(filled);
  if (entries.length === 0) return text;
  const firstLine = text.split(/\r?\n/).find((l) => l.trim() !== '' && !l.trim().startsWith('#')) ?? '';
  let lines = entries.map(([alpha2, m]) => `${alpha2}=${m}`);
  if (/territory/i.test(firstLine)) {
    // CSV (as parseMultiplierText reads it): rows with the territory and multiplier in the header's columns
    const header = (parseCsvRecords(firstLine)[0]?.cells ?? []).map((h) => h.trim().toLowerCase());
    lines = entries.map(([alpha2, m]) => header.map((h) => (h === 'territory' ? alpha2 : h === 'multiplier' ? m : '')).join(','));
  }
  return `${text.replace(/\s+$/, '')}\n${lines.join('\n')}\n`;
}
