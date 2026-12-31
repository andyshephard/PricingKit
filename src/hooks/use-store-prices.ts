import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { apiFetch } from '@/lib/web/client';
import { decimalEquals, isDecimalString, type Decimal, type StorePriceResult, type StorePriceTable } from '@/lib/pricing';
import type { StorePriceColumn } from '@/components/pricing/review-dialog';

/**
 * The store's own conversion of a product's current base price (PRI-267,
 * "Store price" column of the bulk reviews). `path` comes from
 * `components/pricing/store-price-column.ts`; null (or `enabled` false: the
 * column switched off) sends nothing. Read-only, cached for ten minutes.
 * `anchor` is the base price the review shows now: it is part of the cache
 * key, so a changed base price (e.g. after an apply) always reads again, and
 * an answer converted from another base price is refused, not cached.
 */
export function useStorePrices(
  path: string | null,
  enabled: boolean,
  app: string | null | undefined,
  anchor?: StorePriceAnchor | null
) {
  return useQuery<StorePriceResult>({
    queryKey: ['store-prices', app ?? '', path ?? '', anchorKeyOf(anchor)],
    queryFn: async () => {
      const response = await apiFetch(path!);
      if (!response.ok) {
        const error = await response.json().catch(() => ({}));
        throw new Error(error.error || 'Failed to read the store prices');
      }
      const result = (await response.json()) as StorePriceResult;
      // Converted from another base price than the review's (the store hasn't
      // caught up yet): an error, so it is never cached as fresh data and the
      // next switch-on reads again (PRI-283)
      const stale = result.storePrices ? staleAnchorReason(result.storePrices, anchor) : null;
      if (stale) throw new Error(`No store figures: ${stale}`);
      return result;
    },
    enabled: enabled && path !== null && Boolean(app),
    staleTime: 10 * 60 * 1000,
    retry: false,
  });
}

/** The base price the review shows for the base territory (alpha-2), when it knows one */
export interface StorePriceAnchor {
  territory: string;
  currency: string;
  price: Decimal;
}

function anchorKeyOf(anchor: StorePriceAnchor | null | undefined): string {
  return anchor ? `${anchor.territory}:${anchor.currency} ${anchor.price}` : '';
}

/**
 * Why a table read for another base price than the review's own is not shown
 * (the store answered before it caught up with a price change), else null.
 * Only compared when both name the same territory.
 */
export function staleAnchorReason(table: StorePriceTable, anchor: StorePriceAnchor | null | undefined): string | null {
  if (!anchor || table.anchor.territory !== anchor.territory) return null;
  const same =
    table.anchor.currency === anchor.currency &&
    isDecimalString(table.anchor.price) &&
    isDecimalString(anchor.price) &&
    decimalEquals(table.anchor.price, anchor.price);
  return same
    ? null
    : `the store converted ${table.anchor.territory} ${table.anchor.currency} ${table.anchor.price}, not the current ${anchor.currency} ${anchor.price}; try again shortly`;
}

/**
 * State for a review's "Store price" column: off until switched on, then one
 * read (`path`). `missing` explains a null path (e.g. no current base price).
 * `anchor` (App Store reads, whose path doesn't carry the price) keys the
 * cache by the current base price; a table read for another one is an error.
 */
export function useStorePriceColumn(
  path: string | null,
  app: string | null | undefined,
  store: string,
  missing: string,
  anchor?: StorePriceAnchor | null
) {
  const [on, setOn] = useState(false);
  const query = useStorePrices(path, on, app, anchor);
  const data = query.data;
  const table: StorePriceTable | null = data?.storePrices ?? null;
  const message = !path
    ? missing
    : query.error
      ? query.error.message
      : data && data.storePrices === null
        ? `No store figures: ${data.reason}`
        : undefined;
  const column: StorePriceColumn = { on, onToggle: setOn, loading: on && query.isFetching, message, store };
  return { table, column };
}
