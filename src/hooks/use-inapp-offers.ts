import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { ApplyRun, ChangeSet, InAppOfferPlanEntry, OpStatus, StoreOffer } from '@/lib/pricing';
import { apiFetch } from '@/lib/web/client';

/** Which store's in-app purchase: a Google Play one-time product or an App Store in-app purchase (product ID / SKU) */
export type InAppStore = 'google' | 'apple';

/** /api/products/<sku>/offers or /api/apple/products/<product id>/offers */
export function inAppOffersPath(store: InAppStore, productId: string): string {
  const id = encodeURIComponent(productId);
  return store === 'google' ? `/api/products/${id}/offers` : `/api/apple/products/${id}/offers`;
}

async function readError(response: Response, fallback: string): Promise<never> {
  if (response.status === 401) throw new Error('401: Unauthorized');
  const body = await response.json().catch(() => ({}));
  throw new Error(typeof body?.error === 'string' ? body.error : fallback);
}

async function getJson<T>(url: string, fallback: string): Promise<T> {
  const response = await apiFetch(url);
  if (!response.ok) return readError(response, fallback);
  return response.json();
}

async function postJson<T>(url: string, body: unknown, fallback: string): Promise<T> {
  const response = await apiFetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  if (!response.ok) return readError(response, fallback);
  return response.json();
}

/** Read-only list of an in-app purchase's offers (Play one-time product offers, App Store offer codes) */
export function useInAppOffers(store: InAppStore, productId: string | undefined) {
  return useQuery<{ offers: StoreOffer[] }>({
    queryKey: ['inapp-offers', store, productId],
    queryFn: () => getJson(inAppOffersPath(store, productId!), 'Failed to fetch offers'),
    enabled: !!productId,
    // A 429 or a spent request budget only gets worse by retrying
    retry: false,
  });
}

/** What the plan routes accept (see src/app/api/_lib/inapp-offers.ts) */
export type InAppOfferPlanRequest = { action: 'create'; [field: string]: unknown } | { action: 'activate' | 'deactivate'; offer: string };

export interface InAppOfferPlanResponse {
  changeSet: ChangeSet;
  hash: string;
  entry: InAppOfferPlanEntry | null;
}

/** Dry run: plan an offer create, or activating / deactivating one (reads only) */
export function usePlanInAppOffer(store: InAppStore, productId: string) {
  return useMutation<InAppOfferPlanResponse, Error, InAppOfferPlanRequest>({
    mutationFn: (body) => postJson(`${inAppOffersPath(store, productId)}/plan`, body, 'Failed to plan the offer'),
  });
}

/** Apply a reviewed plan; `confirm` is its hash */
export function useApplyInAppOfferPlan(store: InAppStore, productId: string) {
  const queryClient = useQueryClient();
  return useMutation<{ run: ApplyRun; summary: Record<OpStatus, number> }, Error, { changeSet: ChangeSet; confirm: string }>({
    mutationFn: (body) => postJson(`${inAppOffersPath(store, productId)}/apply`, body, 'Failed to apply the offer plan'),
    onSettled: () => {
      queryClient.invalidateQueries({ queryKey: ['inapp-offers', store, productId] });
    },
  });
}
