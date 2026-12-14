// Custom strategy multiplier tables from CSV.
//
// The CSV has a header row naming a "territory" column and a "multiplier"
// column; other columns are ignored. So a price export with a "multiplier"
// column added works as it is: the prices CSV (pricingkit.prices v1, its
// "# pricingkit.prices v1" first line is skipped and so are its offer rows,
// those with an offer_kind) or the older export CSV (src/lib/export/csv.ts).
// Rows with an empty multiplier are skipped. RFC 4180 quoting is understood.
// Errors give source line numbers and column names only, never cell contents
// (territory codes included).
// Framework-free: no file access (the CLI reads the file).

import { compareDecimal, decimalFromNumber, isDecimalString, normalizeDecimal, type Decimal } from './decimal';
import { PRICES_CSV_FORMAT_LINE, PricesCsvError, parseCsvRecords } from './prices-csv';

export class MultiplierCsvError extends Error {
  constructor(public readonly issues: string[]) {
    super(`Invalid multiplier CSV:\n- ${issues.join('\n- ')}`);
    this.name = 'MultiplierCsvError';
  }
}

/** CSV text -> { territory: multiplier }. Throws MultiplierCsvError listing every problem by line. */
export function parseMultiplierCsv(text: string): Record<string, Decimal> {
  let records: Array<{ line: number; cells: string[] }>;
  try {
    records = parseCsvRecords(text);
  } catch (err) {
    if (err instanceof PricesCsvError) throw new MultiplierCsvError(err.issues);
    throw err;
  }
  // A prices CSV export starts with its format line; the header follows it
  const first = records[0];
  if (first && PRICES_CSV_FORMAT_LINE.test(first.cells[0]?.trim() ?? '') && first.cells.slice(1).every((c) => c.trim() === '')) records = records.slice(1);
  if (records.length === 0) throw new MultiplierCsvError(['the file is empty']);
  const header = records[0].cells.map((h) => h.trim().toLowerCase());
  const territoryCol = header.indexOf('territory');
  const multiplierCol = header.indexOf('multiplier');
  const offerKindCol = header.indexOf('offer_kind');
  const issues: string[] = [];
  if (territoryCol < 0) issues.push('the header has no "territory" column');
  if (multiplierCol < 0) issues.push('the header has no "multiplier" column');
  if (issues.length > 0) throw new MultiplierCsvError(issues);
  const out: Record<string, Decimal> = {};
  records.slice(1).forEach(({ line, cells: row }) => {
    if (offerKindCol >= 0 && (row[offerKindCol] ?? '').trim() !== '') return; // an offer price row of a prices CSV
    const territory = (row[territoryCol] ?? '').trim();
    const multiplier = (row[multiplierCol] ?? '').trim();
    if (multiplier === '') return; // e.g. an export row left without a multiplier
    if (!/^[A-Z]{2}$/.test(territory)) {
      issues.push(`line ${line}: territory must be ISO 3166-1 alpha-2, e.g. "GB"`);
      return;
    }
    if (!isDecimalString(multiplier)) {
      issues.push(`line ${line}: the multiplier must be a plain decimal such as 0.8`);
      return;
    }
    if (territory in out) {
      issues.push(`line ${line}: the territory is listed twice`);
      return;
    }
    out[territory] = normalizeDecimal(multiplier);
  });
  if (issues.length === 0 && Object.keys(out).length === 0) issues.push('no row has a multiplier');
  if (issues.length > 0) throw new MultiplierCsvError(issues);
  return out;
}

/** Custom multipliers are kept within [0.01, 10] (spec.ts checks the same range) */
export const MIN_CUSTOM_MULTIPLIER = '0.01';
export const MAX_CUSTOM_MULTIPLIER = '10';

/**
 * A multiplier table typed or pasted in the web app: either CSV with a
 * header (as parseMultiplierCsv), or one territory per line as "GB=0.9",
 * "GB 0.9" or "GB,0.9" (blank lines and lines starting with # ignored).
 * Territories are upper-cased. Each multiplier must be within [0.01, 10].
 */
export function parseMultiplierText(text: string): Record<string, Decimal> {
  const firstLine = text.split(/\r?\n/).find((l) => l.trim() !== '' && !l.trim().startsWith('#')) ?? '';
  let table: Record<string, Decimal>;
  if (/territory/i.test(firstLine)) {
    table = parseMultiplierCsv(text);
  } else {
    table = {};
    const issues: string[] = [];
    text.split(/\r?\n/).forEach((raw, index) => {
      const line = raw.trim();
      if (line === '' || line.startsWith('#')) return;
      const match = /^([A-Za-z]{2})\s*[=,:\s]\s*([0-9.]+)$/.exec(line);
      if (!match || !isDecimalString(match[2])) {
        issues.push(`line ${index + 1}: expected a territory and a multiplier, e.g. GB=0.9`);
        return;
      }
      const territory = match[1].toUpperCase();
      if (territory in table) issues.push(`line ${index + 1}: the territory is listed twice`);
      else table[territory] = normalizeDecimal(match[2]);
    });
    if (issues.length === 0 && Object.keys(table).length === 0) issues.push('no multipliers');
    if (issues.length > 0) throw new MultiplierCsvError(issues);
  }
  const outOfRange = Object.entries(table).filter(([, m]) => compareDecimal(m, MIN_CUSTOM_MULTIPLIER) < 0 || compareDecimal(m, MAX_CUSTOM_MULTIPLIER) > 0);
  if (outOfRange.length > 0) throw new MultiplierCsvError([`${outOfRange.length} multiplier(s) outside ${MIN_CUSTOM_MULTIPLIER} to ${MAX_CUSTOM_MULTIPLIER}`]);
  return table;
}

/**
 * Multipliers relative to the base territory, as numbers for
 * calculateBulkPrices (the base territory's own defaults to 1).
 */
export function relativeMultipliers(table: Record<string, Decimal>, baseTerritory: string): Record<string, number> {
  const base = Number(table[baseTerritory] ?? '1');
  const out: Record<string, number> = { [baseTerritory]: 1 };
  for (const [territory, m] of Object.entries(table)) out[territory] = Number(m) / base;
  return out;
}

/** A territory the custom table leaves out, filled from PPP */
export interface FilledMultiplier {
  /** The PPP multiplier relative to the base territory, unclamped: what the territory is priced with */
  relative: number;
  /** The same in the table's own units (x the table's base multiplier, 1 if absent), to 4 decimals: for display */
  table: Decimal;
  /** Whether `table` is a valid table entry (within [0.01, 10]), so it can be copied into the table */
  copyable: boolean;
}

/**
 * The territories a custom table leaves out (the board's "no skips" rule: a
 * selected territory is never left unpriced, and never priced at a silent
 * 1.0). Each gets its PPP multiplier relative to the base territory
 * (`pppRelative`, e.g. pppFillMultiplier), used as it is (index figures are
 * never clamped); the table-unit value is for display and copying only. The
 * base territory and territories in the table are never filled. Keys are
 * alpha-2, sorted.
 */
export function fillMissingMultipliers(
  table: Record<string, Decimal>,
  baseTerritory: string,
  territories: string[],
  pppRelative: (territory: string) => number
): Record<string, FilledMultiplier> {
  const baseMultiplier = Number(table[baseTerritory] ?? '1');
  const filled: Record<string, FilledMultiplier> = {};
  for (const territory of [...new Set(territories)].sort()) {
    if (territory === baseTerritory || territory in table) continue;
    const relative = pppRelative(territory);
    if (!Number.isFinite(relative) || relative <= 0) continue;
    const tableValue = decimalFromNumber(relative * baseMultiplier, 4);
    const copyable = compareDecimal(tableValue, MIN_CUSTOM_MULTIPLIER) >= 0 && compareDecimal(tableValue, MAX_CUSTOM_MULTIPLIER) <= 0;
    filled[territory] = { relative, table: tableValue, copyable };
  }
  return filled;
}
