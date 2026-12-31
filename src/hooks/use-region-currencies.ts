import { useQuery } from '@tanstack/react-query';
import { useAuthStore } from '@/store/auth-store';
import { apiFetch } from '@/lib/web/client';

export interface RegionCurrencies {
  regionsVersion?: string;
  /** alpha-2 -> the currency Google Play bills the region in now */
  currencies: Record<string, string>;
  /** alpha-2 -> Play's own conversion out of US dollars (tax taken out), for currencies without a live exchange rate */
  usdRates?: Record<string, { currency: string; unitsPerUsd: number }>;
  /** alpha-2 -> price over price before tax, from the same conversion (the opt-in local-tax adjustment, PRI-265) */
  taxFactors?: Record<string, number>;
}

/**
 * Google Play's live billing currency per region for the selected app (one
 * read-only price conversion, cached for an hour). Used to flag a region Play
 * moved to a new currency and to price edits in it; the built-in region table
 * is only a fallback while this loads or if it fails.
 */
export function useRegionCurrencies(enabled = true) {
  const packageName = useAuthStore((state) => state.packageName);
  return useQuery<RegionCurrencies>({
    queryKey: ['region-currencies', 'google', packageName],
    queryFn: async () => {
      const response = await apiFetch('/api/region-currencies');
      if (!response.ok) {
        const error = await response.json().catch(() => ({}));
        throw new Error(error.error || 'Failed to read region currencies');
      }
      return response.json();
    },
    enabled: enabled && Boolean(packageName),
    staleTime: 60 * 60 * 1000,
    retry: false,
  });
}
