// Ending (deactivate) and re-activating App Store offer codes, introductory
// and win-back offers from the web app: which actions an offer card offers,
// the key the plan route needs and the review rows. Promotional offers have
// no active switch or end date (planOfferLifecycle refuses them).

import { introOfferKey, type ChangeOp, type OfferState, type StoreOffer } from '@/lib/pricing';
import type { ReviewChange } from '@/components/pricing/review-summary';

export type LifecycleKind = 'apple.offerCode' | 'apple.intro' | 'apple.winBack';
export type LifecycleAction = 'deactivate' | 'activate';

export function isLifecycleKind(kind: string): kind is LifecycleKind {
  return kind === 'apple.offerCode' || kind === 'apple.intro' || kind === 'apple.winBack';
}

/** Intro and win-back offers end on a date; offer codes have an active switch */
export function endsOnDate(kind: LifecycleKind): boolean {
  return kind !== 'apple.offerCode';
}

/**
 * The actions an offer card shows. None for promotional offers, offers with
 * read problems (view-only: nothing is planned from a partial read) or
 * unknown terms. Offer codes: Deactivate when active, Activate when not.
 * Intro and win-back offers: Deactivate (set or move the end date) always,
 * Activate (remove the end date) when one is set.
 */
export function lifecycleActions(offer: StoreOffer): LifecycleAction[] {
  if (!isLifecycleKind(offer.kind) || !offer.mode || !offer.duration) return [];
  if ((offer.problems?.length ?? 0) > 0 || Object.keys(offer.territoryProblems ?? {}).length > 0) return [];
  if (offer.kind === 'apple.offerCode') return offer.status?.active === false ? ['activate'] : ['deactivate'];
  return offer.schedule?.end ? ['deactivate', 'activate'] : ['deactivate'];
}

/**
 * The key planOfferLifecycle finds the offer by: the offer code name or
 * win-back offerId, and for introductory offers their terms and start date
 * (`introOfferKey`, without the end date the list groups by).
 */
export function offerLifecycleKey(offer: StoreOffer): string {
  if (offer.kind === 'apple.intro' && offer.mode && offer.duration) {
    return introOfferKey({ mode: offer.mode, duration: offer.duration, periods: offer.periods, ...(offer.schedule?.start ? { start: offer.schedule.start } : {}) });
  }
  return offer.key;
}

/** Today as YYYY-MM-DD in the browser's time zone: the default end date */
export function localToday(now = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

function stateOf(op: ChangeOp): { before: OfferState | null; after: OfferState | null } | null {
  if (!('target' in op) || !('offer' in op.target)) return null;
  return { before: (op.before as OfferState | null) ?? null, after: (op.after as OfferState | null) ?? null };
}

/** The plan's one op as review rows: the active switch (offer codes) or the end date (intro, win-back) before and after */
export function lifecycleReviewChanges(op: ChangeOp, kind: LifecycleKind): ReviewChange[] {
  const states = stateOf(op);
  if (!states) return [];
  if (!endsOnDate(kind)) {
    const label = (s: OfferState | null) => (s?.active === false ? 'Inactive' : 'Active');
    return [{ id: 'active', label: 'Offer code', before: label(states.before), after: label(states.after), beforeAmount: null, afterAmount: null }];
  }
  return [
    {
      id: 'end',
      label: 'End date',
      before: states.before?.schedule?.end ?? 'none',
      after: states.after?.schedule?.end ?? 'none (runs on)',
      beforeAmount: null,
      afterAmount: null,
    },
  ];
}
