import { useQuery } from '@tanstack/react-query';
import { useAuthStore } from '@/store/auth-store';
import { apiFetch } from '@/lib/web/client';
import type { StoreExchangeRates } from '@/lib/pricing';

function useStoreRates(kind: 'subscriptions' | 'products', id: string, enabled: boolean) {
  const bundleId = useAuthStore((state) => state.bundleId);
  return useQuery<StoreExchangeRates>({
    queryKey: ['apple-store-rates', kind, bundleId, id],
    queryFn: async () => {
      const response = await apiFetch(`/api/apple/${kind}/${encodeURIComponent(id)}/store-rates`);
      if (!response.ok) {
        const error = await response.json().catch(() => ({}));
        throw new Error(error.error || 'Failed to read App Store price equalizations');
      }
      return response.json();
    },
    enabled: enabled && Boolean(bundleId) && Boolean(id),
    staleTime: 60 * 60 * 1000,
    retry: false,
  });
}

/**
 * The App Store's own conversion out of US dollars (Apple's equalizations of
 * the subscription's USA price point near USD 100; read-only, cached for an
 * hour). The bulk pricing dialog asks for it only when a currency has no live
 * exchange rate, and uses it before the built-in fallback rates (PRI-197).
 */
export function useAppleStoreRates(subscriptionId: string, enabled: boolean) {
  return useStoreRates('subscriptions', subscriptionId, enabled);
}

/** The same for an in-app purchase, by its product ID / SKU (PRI-213) */
export function useAppleInAppPurchaseStoreRates(productId: string, enabled: boolean) {
  return useStoreRates('products', productId, enabled);
}
