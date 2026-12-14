// Custom strategy multiplier tables from CSV.
//
// The CSV has a header row naming a "territory" column and a "multiplier"
// column; other columns are ignored. So a price export
// (pricingkit export / the web app's CSV, see src/lib/export/csv.ts) with a
// "multiplier" column added works as it is: rows with an empty multiplier
// are skipped. RFC 4180 quoting is understood. Errors give line numbers and
// column names only, never cell contents (territory codes included).
// Framework-free: no file access (the CLI reads the file).

import { compareDecimal, decimalFromNumber, isDecimalString, normalizeDecimal, type Decimal } from './decimal';

export class MultiplierCsvError extends Error {
  constructor(public readonly issues: string[]) {
    super(`Invalid multiplier CSV:\n- ${issues.join('\n- ')}`);
    this.name = 'MultiplierCsvError';
  }
}

/** RFC 4180 rows (quoted fields, "" escapes, CRLF or LF). Throws on an unterminated quote. */
export function parseCsvRows(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let quoted = false;
  let i = 0;
  const input = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  while (i < input.length) {
    const ch = input[i];
    if (quoted) {
      if (ch === '"') {
        if (input[i + 1] === '"') {
          field += '"';
          i += 2;
          continue;
        }
        quoted = false;
        i++;
        continue;
      }
      field += ch;
      i++;
      continue;
    }
    if (ch === '"' && field === '') {
      quoted = true;
      i++;
    } else if (ch === ',') {
      row.push(field);
      field = '';
      i++;
    } else if (ch === '\n' || ch === '\r') {
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
      i += ch === '\r' && input[i + 1] === '\n' ? 2 : 1;
    } else {
      field += ch;
      i++;
    }
  }
  if (quoted) throw new MultiplierCsvError(['a quoted field is not closed']);
  if (field !== '' || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  return rows.filter((r) => !(r.length === 1 && r[0].trim() === ''));
}

/** CSV text -> { territory: multiplier }. Throws MultiplierCsvError listing every problem by line. */
export function parseMultiplierCsv(text: string): Record<string, Decimal> {
  const rows = parseCsvRows(text);
  if (rows.length === 0) throw new MultiplierCsvError(['the file is empty']);
  const header = rows[0].map((h) => h.trim().toLowerCase());
  const territoryCol = header.indexOf('territory');
  const multiplierCol = header.indexOf('multiplier');
  const issues: string[] = [];
  if (territoryCol < 0) issues.push('the header has no "territory" column');
  if (multiplierCol < 0) issues.push('the header has no "multiplier" column');
  if (issues.length > 0) throw new MultiplierCsvError(issues);
  const out: Record<string, Decimal> = {};
  rows.slice(1).forEach((row, index) => {
    const line = index + 2;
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

/**
 * Multipliers for the territories a custom table leaves out (the board's "no
 * skips" rule: a selected territory is never left unpriced, and never priced
 * at a silent 1.0). Each gets its PPP multiplier relative to the base
 * territory (`pppRelative`, e.g. pppFillMultiplier), expressed in the table's
 * own units (times the table's base multiplier, 1 if absent), to 4 decimals
 * and within [0.01, 10]. The base territory and territories in the table are
 * never filled. Keys are alpha-2, sorted.
 */
export function fillMissingMultipliers(
  table: Record<string, Decimal>,
  baseTerritory: string,
  territories: string[],
  pppRelative: (territory: string) => number
): Record<string, Decimal> {
  const baseMultiplier = Number(table[baseTerritory] ?? '1');
  const min = Number(MIN_CUSTOM_MULTIPLIER);
  const max = Number(MAX_CUSTOM_MULTIPLIER);
  const filled: Record<string, Decimal> = {};
  for (const territory of [...new Set(territories)].sort()) {
    if (territory === baseTerritory || territory in table) continue;
    const m = pppRelative(territory) * baseMultiplier;
    if (!Number.isFinite(m) || m <= 0) continue;
    filled[territory] = normalizeDecimal(decimalFromNumber(Math.min(max, Math.max(min, m)), 4));
  }
  return filled;
}
