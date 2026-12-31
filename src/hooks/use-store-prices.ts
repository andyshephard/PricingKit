import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { apiFetch } from '@/lib/web/client';
import type { StorePriceResult, StorePriceTable } from '@/lib/pricing';
import type { StorePriceColumn } from '@/components/pricing/review-dialog';

/**
 * The store's own conversion of a product's current base price (PRI-267,
 * "Store price" column of the bulk reviews). `path` comes from
 * `components/pricing/store-price-column.ts`; null (or `enabled` false: the
 * column switched off) sends nothing. Read-only, cached for ten minutes.
 */
export function useStorePrices(path: string | null, enabled: boolean, app: string | null | undefined) {
  return useQuery<StorePriceResult>({
    queryKey: ['store-prices', app ?? '', path ?? ''],
    queryFn: async () => {
      const response = await apiFetch(path!);
      if (!response.ok) {
        const error = await response.json().catch(() => ({}));
        throw new Error(error.error || 'Failed to read the store prices');
      }
      return response.json();
    },
    enabled: enabled && path !== null && Boolean(app),
    staleTime: 10 * 60 * 1000,
    retry: false,
  });
}

/**
 * State for a review's "Store price" column: off until switched on, then one
 * read (`path`). `missing` explains a null path (e.g. no current base price).
 */
export function useStorePriceColumn(path: string | null, app: string | null | undefined, store: string, missing: string) {
  const [on, setOn] = useState(false);
  const query = useStorePrices(path, on, app);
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
