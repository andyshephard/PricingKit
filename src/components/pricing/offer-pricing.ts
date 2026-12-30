// The shared offer pricing picker (PRI-257, board 2026-12-30: offers get the
// same pricing options as base prices) as plain data: the form state, the
// pricing rule it sends to the offer plan routes (the core's OfferPricingRule:
// percentOfCurrent, fixed, strategy), and the per-territory facts a plan's
// strategy preview gives for the preview and review rows. Pure, so the
// dialogs' wiring is tested without a DOM. The server prices the strategy
// (strategyOfferTargets: built-in indexes and fallback rates, then the
// store's own conversion), exactly as a CLI offer plan does.

import {
  isDecimalString,
  MultiplierCsvError,
  normalizeDecimal,
  parseMultiplierText,
  type OfferPlanEntry,
  type OfferPreviewRow,
  type OfferStrategyPreview,
  type SpecRounding,
  type SpecStrategy,
} from '@/lib/pricing';
import type { CustomPricing } from './custom-fill';
import type { ReviewChange } from './review-summary';

export const STRATEGY_LABELS: Record<SpecStrategy, string> = {
  ppp: 'PPP',
  'ppp-household': 'Household PPP',
  bigmac: 'Big Mac Index',
  netflix: 'Netflix Index',
  direct: 'Exchange rates only',
  custom: 'Custom multipliers',
};

export const ROUNDING_LABELS: Record<SpecRounding, string> = {
  none: 'No rounding (snap only)',
  'nearest-99': 'Nearest .99',
  'round-up': 'Round up',
  'nearest-x9': 'Nearest .x9',
  'round-up-x9': 'Round up to .x9',
};

const SOURCE_LABELS: Record<string, string> = {
  static: 'PPP index',
  'imf-weo': 'PPP (IMF)',
  'world-bank': 'PPP (World Bank)',
  'big-mac': 'Big Mac Index',
  netflix: 'Netflix Index',
  custom: 'your table',
  'ppp-fill': 'PPP fill',
  direct: 'exchange rate only',
};

const RATE_SOURCE_LABELS: Record<string, string> = {
  spec: "the rule's rates",
  fallback: 'built-in fallback rates',
  store: "the store's own conversion",
};

export interface StrategyForm {
  strategy: SpecStrategy;
  /** alpha-2, e.g. US */
  baseTerritory: string;
  /** The offer's price there, in the offer's own unit (pay up front: the total) */
  baseAmount: string;
  /** custom: the multiplier table as typed or pasted (GB=0.9 lines, or CSV) */
  multipliers: string;
  rounding: SpecRounding;
}

/** A strategy form to start from: App Store snaps only by default, Google Play rounds to .99 (the spec defaults per store) */
export function initialStrategyForm(store: 'apple' | 'google', baseTerritory = 'US'): StrategyForm {
  return { strategy: 'ppp', baseTerritory, baseAmount: '', multipliers: '', rounding: store === 'apple' ? 'none' : 'nearest-99' };
}

/** The custom table, read as the bulk modals read it; undefined while empty or invalid */
export function parseMultipliers(text: string): { table?: Record<string, string>; errors: string[] } {
  if (text.trim() === '') return { errors: [] };
  try {
    return { table: parseMultiplierText(text), errors: [] };
  } catch (error) {
    return { errors: error instanceof MultiplierCsvError ? error.issues : ['the table could not be read'] };
  }
}

/** The body's strategy rule (rounding always sent, so a store default never applies unseen) */
export interface StrategyRuleRequest {
  type: 'strategy';
  strategy: SpecStrategy;
  base: { territory: string; amount: string };
  rounding: SpecRounding;
  multipliers?: Record<string, string>;
  snap?: 'nearest' | 'floor' | 'ceil';
}

export function strategyRule(form: StrategyForm): { rule: StrategyRuleRequest } | { error: string } {
  const territory = form.baseTerritory.trim().toUpperCase();
  if (!/^[A-Z]{2}$/.test(territory)) return { error: 'Base territory: a two-letter code such as US' };
  const amount = form.baseAmount.trim();
  if (!isDecimalString(amount) || Number(amount) <= 0) return { error: 'Base price: an amount above 0 such as 4.99' };
  const rule: StrategyRuleRequest = { type: 'strategy', strategy: form.strategy, base: { territory, amount: normalizeDecimal(amount) }, rounding: form.rounding };
  if (form.strategy === 'custom') {
    const { table, errors } = parseMultipliers(form.multipliers);
    if (errors.length) return { error: `Custom multipliers: ${errors[0]}` };
    if (!table || Object.keys(table).length === 0) return { error: 'Custom multipliers: type or paste the table (one territory per line, e.g. GB=0.9)' };
    rule.multipliers = table;
  }
  return { rule };
}

/** Fixed prices typed one territory per line ("GB=4.99", "GB 4.99" or "GB,4.99"), each in the territory's own currency */
export function parseFixedPrices(text: string): { prices: Record<string, string> } | { error: string } {
  const prices: Record<string, string> = {};
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (line === '' || line.startsWith('#')) continue;
    const m = /^([A-Za-z]{2})\s*[=,\s]\s*([^\s,=]+)$/.exec(line);
    if (!m) return { error: `line ${i + 1}: write a territory and a price, e.g. GB=4.99` };
    const territory = m[1].toUpperCase();
    if (!isDecimalString(m[2])) return { error: `line ${i + 1}: the price is an amount such as 4.99` };
    if (territory in prices) return { error: `line ${i + 1}: ${territory} is listed twice` };
    prices[territory] = normalizeDecimal(m[2]);
  }
  return Object.keys(prices).length ? { prices } : { error: 'give at least one territory a price, e.g. GB=4.99' };
}

/** percentOfCurrent / fixed rounding as the body carries it: "none" is left out, so such a plan is the one it always was */
export function roundingField(rounding: SpecRounding): { rounding?: Exclude<SpecRounding, 'none'> } {
  return rounding === 'none' ? {} : { rounding };
}

/** The App Store promotional offer dialog's pricing (create and re-price) */
export interface AppleOfferPricingForm {
  type: 'percentOfCurrent' | 'fixed' | 'strategy';
  percent: string;
  basis: 'perPeriod' | 'totalOverDuration';
  snap: 'nearest' | 'floor' | 'ceil';
  /** percentOfCurrent and fixed */
  rounding: SpecRounding;
  /** fixed: one territory per line */
  fixed: string;
  strategy: StrategyForm;
}

export type AppleOfferPricingRequest =
  | { type: 'percentOfCurrent'; percent: string; basis: AppleOfferPricingForm['basis']; snap: AppleOfferPricingForm['snap']; rounding?: Exclude<SpecRounding, 'none'> }
  | { type: 'fixed'; prices: Record<string, string>; rounding?: Exclude<SpecRounding, 'none'> }
  | StrategyRuleRequest;

export function initialApplePricingForm(basis: AppleOfferPricingForm['basis']): AppleOfferPricingForm {
  return { type: 'percentOfCurrent', percent: '50', basis, snap: 'nearest', rounding: 'none', fixed: '', strategy: initialStrategyForm('apple') };
}

export function applePricingRequest(form: AppleOfferPricingForm): { pricing: AppleOfferPricingRequest } | { error: string } {
  switch (form.type) {
    case 'percentOfCurrent': {
      const percent = form.percent.trim();
      if (!/^\d+(\.\d{1,4})?$/.test(percent)) return { error: 'Percent: a number such as 50' };
      return { pricing: { type: 'percentOfCurrent', percent, basis: form.basis, snap: form.snap, ...roundingField(form.rounding) } };
    }
    case 'fixed': {
      const parsed = parseFixedPrices(form.fixed);
      if ('error' in parsed) return { error: `Fixed prices: ${parsed.error}` };
      return { pricing: { type: 'fixed', prices: parsed.prices, ...roundingField(form.rounding) } };
    }
    case 'strategy': {
      const parsed = strategyRule(form.strategy);
      if ('error' in parsed) return parsed;
      return { pricing: { ...parsed.rule, snap: form.snap } };
    }
  }
}

/**
 * The plan's PPP fills as the custom table input shows them (count, "Copy
 * into the table to edit"): fills within the table range 0.01 to 10 can be
 * copied. Empty before a preview.
 */
export function strategyFillPricing(preview: OfferStrategyPreview | undefined): CustomPricing {
  const filled: Record<string, string> = { ...(preview?.filled ?? {}) };
  const copyable = Object.fromEntries(Object.entries(filled).filter(([, m]) => Number(m) >= 0.01 && Number(m) <= 10));
  return {
    regions: Object.keys(filled),
    relative: {},
    filled,
    copyable,
    fillNote: (code) => (code in filled ? `Not in your table: priced with its PPP multiplier (${filled[code]})` : undefined),
  };
}

/** Whether the plan priced the territory from PPP because the custom table left it out */
export function isPppFill(preview: OfferStrategyPreview | undefined, territory: string): boolean {
  return !!preview && territory in preview.filled;
}

/**
 * How the strategy priced one territory, for the preview and the review:
 * the computed (unsnapped) price, the multiplier relative to the base and
 * its source, the exchange rate's source, then the row's warnings.
 */
export function strategyDetail(
  preview: OfferStrategyPreview | undefined,
  territory: string,
  computed?: { amount: string | null | undefined; currency: string },
  warnings: string[] = []
): string | undefined {
  if (!preview) return undefined;
  const d = preview.territories?.[territory];
  const parts: string[] = [];
  if (computed?.amount) parts.push(`computed ${computed.amount} ${computed.currency}`);
  if (d) {
    parts.push(`×${d.multiplier} (${SOURCE_LABELS[d.source] ?? d.source})`);
    if (d.exchangeRateSource && d.exchangeRateSource !== 'spec') parts.push(`rate from ${RATE_SOURCE_LABELS[d.exchangeRateSource] ?? d.exchangeRateSource}`);
  }
  parts.push(...warnings);
  return parts.length ? parts.join(' · ') : undefined;
}

/** An App Store offer plan's derivation rows: percent-of-current rules, or a strategy's snapped targets */
export function appleOfferRows(entry: OfferPlanEntry): OfferPreviewRow[] {
  return entry.derivation?.rows ?? entry.strategy?.derivation?.rows ?? [];
}

/**
 * An App Store offer plan's per-territory prices as review rows (same
 * currency before and after). A strategy offer's rows also say how each
 * territory was priced (computed price, multiplier, source, warnings) and
 * mark PPP fills.
 */
export function appleOfferReviewChanges(entry: OfferPlanEntry, territoryName: (alpha2: string) => string = (t) => t): ReviewChange[] {
  const rows = new Map(appleOfferRows(entry).map((r) => [r.territory, r]));
  return entry.changes.map(({ territory, before, after }) => {
    const sameCurrency = before && before.currency === after.currency;
    const row = rows.get(territory);
    const detail = entry.strategy
      ? strategyDetail(entry.strategy, territory, row ? { amount: row.exactTarget, currency: row.currency } : undefined, row?.flags.filter((f) => f.severity === 'warning').map((f) => f.message) ?? [])
      : undefined;
    return {
      id: territory,
      label: territoryName(territory),
      before: before ? `${before.amount} ${before.currency}` : 'none',
      after: `${after.amount} ${after.currency}`,
      beforeAmount: sameCurrency ? Number(before.amount) : null,
      afterAmount: Number(after.amount),
      ...(isPppFill(entry.strategy, territory) ? { note: 'PPP fill' } : {}),
      ...(detail ? { detail } : {}),
    };
  });
}
