// The "cpi" table of a stale-PPP "inflate" policy (pppStaleness), shared by
// spec strategy targets (spec.ts) and offer strategy rules (offers.ts) without
// either importing the other. Two forms, one per table (PRI-270):
//   ratios          { "AR": "3.1" }: CPI now / CPI in the PPP data year. Right
//                   when every stale territory has one data year (GDP PPP, or
//                   household PPP whose stale territories share a year), the
//                   base's ratio over that same year.
//   levels by year  { "AR": { "2021": "100", "2026": "310" } }: CPI index
//                   values; the planner compares each territory and the base
//                   over the territory's own data year, as /api/ppp does.

import { z } from 'zod';
import type { Decimal } from './decimal';

/** CPI index values by year ("2021" -> level) */
export type CpiLevels = Record<string, Decimal>;
/** Per territory: a CPI ratio, or CPI levels by year (one form per table) */
export type PppCpiTable = Record<string, Decimal | CpiLevels>;

/** The cpi table's schema, from the caller's territory and positive-decimal schemas */
export function pppCpiTableSchema(territory: z.ZodType<string>, positiveDecimal: z.ZodType<string>) {
  // Years are checked here, not as record keys: zod reports a bad key only as "Invalid key in record"
  const levels = z.record(z.string(), positiveDecimal).superRefine((v, ctx) => {
    if (Object.keys(v).length === 0) ctx.addIssue({ code: 'custom', message: 'CPI levels need at least one year' });
    for (const year of Object.keys(v)) if (!/^\d{4}$/.test(year)) ctx.addIssue({ code: 'custom', message: 'a CPI year must be four digits, e.g. "2021"', path: [year] });
  });
  // One schema per shape (not a union), so a bad year or level reports its own message
  const entry = z.unknown().transform((value, ctx): Decimal | CpiLevels => {
    const parsed = (typeof value === 'object' && value !== null ? levels : positiveDecimal).safeParse(value);
    if (parsed.success) return parsed.data;
    for (const issue of parsed.error.issues) ctx.addIssue({ code: 'custom', message: issue.message, path: issue.path as PropertyKey[] });
    return z.NEVER;
  });
  return z.record(territory, entry).superRefine((table, ctx) => {
    const forms = new Set(Object.values(table).map((v) => typeof v));
    if (forms.size > 1) ctx.addIssue({ code: 'custom', message: 'give CPI ratios for every territory or CPI levels by year for every territory, not both' });
  });
}

/** True when the table gives CPI levels by year (else ratios, or empty) */
export function isCpiLevelsTable(table: PppCpiTable | undefined): table is Record<string, CpiLevels> {
  return Object.values(table ?? {}).some((v) => typeof v === 'object');
}
