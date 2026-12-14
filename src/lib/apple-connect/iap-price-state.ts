// Pure: turns the strict in-app purchase price entries
// (listInAppPurchasePriceEntries) into per-territory current / scheduled
// prices. Shared by AppleAdapter.fetchInAppPurchaseState (CLI export) and
// /api/export and the in-app purchase detail route, so all read an in-app
// purchase the same way.

import {
  isDecimalString,
  normalizeDecimal,
  normalizeStartDate,
  type PriceValue,
  type TerritoryPriceState,
} from '@/lib/pricing';
import type { InAppPurchasePriceEntry } from './products';
import type { AppleProductPrice } from './types';
import { alpha2ToAlpha3 } from './territories';

/**
 * Groups entries by territory (from the relationship only) and, as of `today`
 * (YYYY-MM-DD), ignores expired entries (end date passed), takes the active
 * entry with the latest start date as current and a future entry as
 * scheduled. Two active prices sharing the latest start date, two future
 * prices, or an entry missing its price point or currency are a problem on
 * that slot, never a pick. Entries without a territory and every problem are
 * also listed in `warnings`.
 */
export function inAppPurchaseTerritoryStates(
  entries: InAppPurchasePriceEntry[],
  today: string
): { territories: Record<string, TerritoryPriceState>; warnings: string[] } {
  const territories: Record<string, TerritoryPriceState> = {};
  const warnings: string[] = [];
  const byTerritory = new Map<string, InAppPurchasePriceEntry[]>();
  for (const entry of entries) {
    if (!entry.territory) {
      warnings.push(entry.problem ?? `price ${entry.priceId} has no territory`);
      continue;
    }
    byTerritory.set(entry.territory, [...(byTerritory.get(entry.territory) ?? []), entry]);
  }
  const value = (entry: InAppPurchasePriceEntry, scheduled: boolean): PriceValue | string => {
    if (entry.problem || !entry.pricePoint || !entry.currency || !isDecimalString(entry.pricePoint.customerPrice)) return entry.problem ?? `unreadable price ${entry.priceId}`;
    return {
      currency: entry.currency,
      amount: normalizeDecimal(entry.pricePoint.customerPrice),
      pricePointId: entry.pricePoint.id,
      ...(isDecimalString(entry.pricePoint.proceeds) ? { proceeds: normalizeDecimal(entry.pricePoint.proceeds) } : {}),
      ...(scheduled && entry.startDate ? { startDate: normalizeStartDate(entry.startDate) } : {}),
    };
  };
  for (const [territory, list] of [...byTerritory].sort(([a], [b]) => a.localeCompare(b))) {
    const live = list.filter((e) => e.endDate === null || normalizeStartDate(e.endDate) > today);
    const future = live.filter((e) => e.startDate !== null && normalizeStartDate(e.startDate) > today);
    const active = live.filter((e) => !future.includes(e));
    const state: TerritoryPriceState = { territory, currency: list.find((e) => e.currency)?.currency ?? '', current: null };
    const problems: { current?: string; scheduled?: string } = {};
    const key = (e: InAppPurchasePriceEntry) => (e.startDate ? normalizeStartDate(e.startDate) : '');
    const latest = active.reduce<string | undefined>((max, e) => (max === undefined || key(e) > max ? key(e) : max), undefined);
    const current = active.filter((e) => key(e) === latest);
    if (current.length > 1) problems.current = `${current.length} prices share the latest start date`;
    else if (current.length === 1) {
      const v = value(current[0], false);
      if (typeof v === 'string') problems.current = v;
      else state.current = v;
    }
    if (future.length > 1) problems.scheduled = `${future.length} future prices (${future.map((e) => `${e.pricePoint?.customerPrice ?? '?'} from ${e.startDate}`).join(', ')})`;
    else if (future.length === 1) {
      const v = value(future[0], true);
      if (typeof v === 'string') problems.scheduled = v;
      else state.scheduled = v;
    }
    if (problems.current || problems.scheduled) {
      state.problems = problems;
      for (const [slot, message] of Object.entries(problems)) warnings.push(`${territory} ${slot}: ${message}`);
    }
    territories[territory] = state;
  }
  return { territories, warnings };
}

/** What the in-app purchase detail route (GET, PATCH response) shows. */
export interface InAppPurchasePriceView {
  /** Current prices, keyed by alpha-3 territory (what the editor and base territory use) */
  prices: Record<string, AppleProductPrice>;
  /** Future prices, keyed by alpha-3 territory, each with its start date */
  scheduledPrices: Record<string, AppleProductPrice>;
  /** Territories or entries that couldn't be read; never replaced by a guess */
  priceProblems: string[];
}

/**
 * The detail view of the strict reader's entries: current and scheduled
 * prices from `inAppPurchaseTerritoryStates`, keyed by alpha-3. A slot with
 * a problem is left out and listed in `priceProblems` with the reader's own
 * warnings.
 */
export function inAppPurchasePriceView(
  entries: InAppPurchasePriceEntry[],
  readWarnings: string[],
  today: string
): InAppPurchasePriceView {
  const { territories, warnings } = inAppPurchaseTerritoryStates(entries, today);
  const view: InAppPurchasePriceView = { prices: {}, scheduledPrices: {}, priceProblems: [...readWarnings, ...warnings] };
  for (const [alpha2, state] of Object.entries(territories)) {
    const territory = alpha2ToAlpha3(alpha2);
    if (!territory) {
      view.priceProblems.push(`unknown territory ${alpha2}`);
      continue;
    }
    if (state.current) view.prices[territory] = appleProductPrice(territory, state.current);
    if (state.scheduled) view.scheduledPrices[territory] = appleProductPrice(territory, state.scheduled);
  }
  return view;
}

function appleProductPrice(territory: string, price: PriceValue): AppleProductPrice {
  return {
    territoryCode: territory,
    currency: price.currency,
    customerPrice: price.amount,
    proceeds: price.proceeds ?? '',
    pricePointId: price.pricePointId ?? '',
    ...(price.startDate ? { startDate: price.startDate } : {}),
  };
}
