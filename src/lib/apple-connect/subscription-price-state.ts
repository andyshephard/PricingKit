// Pure: turns the strict subscription price entries (listSubscriptionPriceEntries)
// into per-territory current / scheduled prices. Shared by
// AppleAdapter.fetchState and the Store price read (store-prices.ts), so
// both judge a subscription's prices the same way.

import {
  isDecimalString,
  normalizeDecimal,
  normalizeStartDate,
  type TerritoryPriceState,
} from '@/lib/pricing';
import type { SubscriptionPriceEntry } from './price-points';

/**
 * Groups entries by territory (alpha-2, from the relationship only) and, as
 * of `today` (YYYY-MM-DD), takes the active entry with the latest start date
 * as current and a future entry as scheduled. Two prices sharing the latest
 * start date, two future prices, or an entry missing its price point or
 * currency are a problem on that slot, never a pick.
 */
export function subscriptionTerritoryStates(
  entries: SubscriptionPriceEntry[],
  today: string
): { territories: Record<string, TerritoryPriceState>; warnings: string[] } {
  const territories: Record<string, TerritoryPriceState> = {};
  const warnings: string[] = [];

  // Group by territory; entries Apple returned without a territory can't be placed at all
  const byTerritory = new Map<string, SubscriptionPriceEntry[]>();
  for (const entry of entries) {
    if (!entry.territory) {
      warnings.push(entry.problem ?? `price ${entry.subscriptionPriceId} has no territory`);
      continue;
    }
    byTerritory.set(entry.territory, [...(byTerritory.get(entry.territory) ?? []), entry]);
  }

  for (const [territory, list] of byTerritory) {
    const future = list.filter((e) => e.startDate !== null && normalizeStartDate(e.startDate) > today);
    const active = list.filter((e) => !future.includes(e));
    const state: TerritoryPriceState = { territory, currency: list.find((e) => e.currency)?.currency ?? '', current: null };
    const problems: { current?: string; scheduled?: string } = {};

    // Current: the active entry with the latest start date (no start date = oldest)
    const key = (e: SubscriptionPriceEntry) => (e.startDate ? normalizeStartDate(e.startDate) : '');
    const latest = active.reduce<string | undefined>((max, e) => (max === undefined || key(e) > max ? key(e) : max), undefined);
    const currentCandidates = active.filter((e) => key(e) === latest);
    if (currentCandidates.length > 1) {
      problems.current = `${currentCandidates.length} prices share the latest start date`;
    } else if (currentCandidates.length === 1) {
      const entry = currentCandidates[0];
      if (entry.problem || !entry.pricePoint || !entry.currency || !isDecimalString(entry.pricePoint.customerPrice)) {
        problems.current = entry.problem ?? `unreadable price ${entry.subscriptionPriceId}`;
      } else {
        state.current = {
          currency: entry.currency,
          amount: normalizeDecimal(entry.pricePoint.customerPrice),
          pricePointId: entry.pricePoint.id,
          ...(isDecimalString(entry.pricePoint.proceeds) ? { proceeds: normalizeDecimal(entry.pricePoint.proceeds) } : {}),
        };
      }
    }

    // Scheduled: Apple keeps one future price per territory. More than one
    // (a create that took effect after an error, or a run stopped between
    // create and delete) is reported, never resolved by picking one.
    if (future.length > 1) {
      problems.scheduled = `${future.length} future prices (${future.map((e) => `${e.pricePoint?.customerPrice ?? '?'} from ${e.startDate}`).join(', ')})`;
    } else if (future.length === 1) {
      const entry = future[0];
      if (entry.problem || !entry.pricePoint || !entry.currency || !isDecimalString(entry.pricePoint.customerPrice)) {
        problems.scheduled = entry.problem ?? `unreadable price ${entry.subscriptionPriceId}`;
      } else {
        state.scheduled = {
          currency: entry.currency,
          amount: normalizeDecimal(entry.pricePoint.customerPrice),
          pricePointId: entry.pricePoint.id,
          startDate: normalizeStartDate(entry.startDate!),
          ...(isDecimalString(entry.pricePoint.proceeds) ? { proceeds: normalizeDecimal(entry.pricePoint.proceeds) } : {}),
        };
        state.refs = { scheduledPriceId: entry.subscriptionPriceId };
      }
    }

    if (problems.current || problems.scheduled) {
      state.problems = problems;
      for (const [slot, message] of Object.entries(problems)) warnings.push(`${territory} ${slot}: ${message}`);
    }
    territories[territory] = state;
  }

  return { territories, warnings };
}
