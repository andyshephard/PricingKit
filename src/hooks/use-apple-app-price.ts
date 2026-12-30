import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import type { AppleProductPrice } from '@/lib/apple-connect/types';
import { apiFetch } from '@/lib/web/client';

interface AppPriceData {
  prices: Record<string, AppleProductPrice>;
  baseTerritory: string;
  hasSchedule: boolean;
}

/**
 * `enabled: false` on Google pages: an App Store request without an App Store
 * key opens the Connect prompt, so only Apple callers may run it.
 */
export function useAppleAppPrice(enabled = true) {
  return useQuery<AppPriceData>({
    queryKey: ['apple', 'app-price'],
    enabled,
    queryFn: async () => {
      const response = await apiFetch('/api/apple/app-price');
      if (!response.ok) {
        if (response.status === 401) {
          throw new Error('401: Unauthorized');
        }
        const error = await response.json();
        throw new Error(error.error || 'Failed to fetch app price');
      }
      return response.json();
    },
  });
}

export function useUpdateAppleAppPrice() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async ({
      prices,
      baseTerritoryId,
    }: {
      prices: Record<string, { pricePointId: string } | { currencyCode: string; units: string; nanos?: number }>;
      baseTerritoryId?: string;
    }) => {
      const response = await apiFetch('/api/apple/app-price', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ prices, baseTerritoryId }),
      });

      if (!response.ok) {
        if (response.status === 401) {
          throw new Error('401: Unauthorized');
        }
        const error = await response.json();
        throw new Error(error.error || 'Failed to update app price');
      }

      return response.json();
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['apple', 'app-price'] });
    },
  });
}
