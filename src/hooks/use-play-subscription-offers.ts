import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { ApplyRun, ChangeSet, OfferPlanEntry, OpStatus, StoreOffer } from '@/lib/pricing';
import type { PlayOfferPlanRequest } from '@/components/subscriptions/play-offer-edit';
import { apiFetch } from '@/lib/web/client';

/** Read-only list of a Google Play subscription's offers, across its base plans */
export function usePlaySubscriptionOffers(productId: string | undefined) {
  return useQuery<{ offers: StoreOffer[] }>({
    queryKey: ['google', 'subscription-offers', productId],
    queryFn: async () => {
      const response = await apiFetch(`/api/subscriptions/${encodeURIComponent(productId!)}/offers`);
      if (!response.ok) {
        if (response.status === 401) throw new Error('401: Unauthorized');
        const body = await response.json().catch(() => ({}));
        throw new Error(body.error || 'Failed to fetch offers');
      }
      return response.json();
    },
    enabled: !!productId,
    // A failed read is not retried: a 429 or a spent request budget only gets worse by retrying
    retry: false,
  });
}

/** An apply that failed; `run` is the run log when the server sent one (Google refused the token mid-run) */
export class PlayOfferApplyError extends Error {
  constructor(
    message: string,
    readonly run?: ApplyRun
  ) {
    super(message);
    this.name = 'PlayOfferApplyError';
  }
}

async function postJson<T>(url: string, body: unknown, fallback: string): Promise<T> {
  const response = await apiFetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  if (!response.ok) {
    const data = await response.json().catch(() => ({}));
    if (response.status === 401) throw new PlayOfferApplyError('401: Unauthorized', data.run);
    throw new PlayOfferApplyError(data.error || fallback, data.run);
  }
  return response.json();
}

export interface PlayOfferPlanResponse {
  changeSet: ChangeSet;
  hash: string;
  entry: OfferPlanEntry;
}

/** Dry run: plan an edit, activation or deactivation of an existing Play offer (reads only) */
export function usePlanPlayOffer(productId: string) {
  return useMutation<PlayOfferPlanResponse, Error, PlayOfferPlanRequest>({
    mutationFn: (body) => postJson(`/api/subscriptions/${encodeURIComponent(productId)}/offers/plan`, body, 'Failed to plan the offer change'),
  });
}

/** Apply a reviewed Play offer plan; `confirm` is the plan's hash */
export function useApplyPlayOfferPlan(productId: string) {
  const queryClient = useQueryClient();
  return useMutation<{ run: ApplyRun; summary: Record<OpStatus, number> }, PlayOfferApplyError, { basePlanId: string; changeSet: ChangeSet; confirm: string }>({
    mutationFn: (body) => postJson(`/api/subscriptions/${encodeURIComponent(productId)}/offers/apply`, body, 'Failed to apply the offer plan'),
    onSettled: () => {
      queryClient.invalidateQueries({ queryKey: ['google', 'subscription-offers', productId] });
    },
  });
}
