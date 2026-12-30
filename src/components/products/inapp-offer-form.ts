// Pure helpers for the in-app purchase Offers card (PRI-253): the create
// form's checks and request body (pricing from the shared offer pricing
// picker, PRI-257: percent of current, fixed per territory or an index
// strategy, with rounding), the review list from a plan entry, and how an
// offer reads in the list. No React, so they are tested directly.

import {
  APPLE_IAP_OFFER_CODE_ELIGIBILITIES,
  APPLE_IAP_OFFER_CODE_KIND,
  compareDecimal,
  describePlayOneTimeRegionPrice,
  isDecimalString,
  isRfc3339Timestamp,
  MAX_PLAY_REDEMPTION_LIMIT,
  PLAY_OFFER_ID_PATTERN,
  storeOfferProblems,
  type AppleIapOfferCodeEligibility,
  type AppleIapOfferCodeState,
  type ApplyRun,
  type ChangeSet,
  type InAppOfferPlanEntry,
  type PlayOneTimeOfferState,
  type StoreOffer,
} from '@/lib/pricing';
import type { ReviewChange } from '@/components/pricing/review-summary';
import { applePricingRequest, initialApplePricingForm, initialStrategyForm, isPppFill, strategyDetail, type AppleOfferPricingForm } from '@/components/pricing/offer-pricing';
import type { InAppStore } from '@/hooks/use-inapp-offers';

export const ELIGIBILITY_LABELS: Record<AppleIapOfferCodeEligibility, string> = {
  NON_SPENDER: 'Customers who never bought it',
  ACTIVE_SPENDER: 'Customers who bought it',
  CHURNED_SPENDER: 'Customers who bought it before (lapsed)',
};

export interface InAppOfferForm {
  /** Play offer ID / App Store offer code name */
  id: string;
  /** The offer's pricing (the shared picker); percentOfCurrent: the share of the current price charged, e.g. "75" = 25% off */
  pricing: AppleOfferPricingForm;
  /** App Store only */
  eligibilities: AppleIapOfferCodeEligibility[];
  /** Play only: create it active, or as a draft */
  state: 'ACTIVE' | 'DRAFT';
  /** Play only: optional RFC 3339 end time */
  endTime: string;
  /** Play only: optional 1..50 */
  redemptionLimit: string;
}

/** In-app purchases have no billing period (basis per purchase); percent rounds down to the currency, as before the picker */
export function emptyInAppOfferForm(store: InAppStore = 'apple'): InAppOfferForm {
  const pricing: AppleOfferPricingForm = { ...initialApplePricingForm('perPeriod'), percent: '', snap: 'floor', strategy: initialStrategyForm(store) };
  return { id: '', pricing, eligibilities: [...APPLE_IAP_OFFER_CODE_ELIGIBILITIES], state: 'ACTIVE', endTime: '', redemptionLimit: '' };
}

/** The pricing as the plan routes take it (in-app: no basis; Google Play: no snap for a strategy, Play has no ladder) */
function inAppPricing(form: InAppOfferForm, store: InAppStore): { pricing: Record<string, unknown> } | { error: string } {
  const built = applePricingRequest(form.pricing);
  if ('error' in built) return built;
  const pricing: Record<string, unknown> = { ...built.pricing };
  if (pricing.type === 'percentOfCurrent') delete pricing.basis;
  if (pricing.type === 'strategy' && store === 'google') delete pricing.snap;
  return { pricing };
}

/** What stops the form from being previewed; empty = ready */
export function inAppOfferFormProblems(form: InAppOfferForm, store: InAppStore): string[] {
  const problems: string[] = [];
  const id = form.id.trim();
  if (!id) problems.push(store === 'google' ? 'Enter an offer ID.' : 'Enter an offer code name.');
  else if (store === 'google' && !PLAY_OFFER_ID_PATTERN.test(id)) problems.push('The offer ID takes lower-case letters, digits and hyphens only (at most 63), and starts with a letter or digit.');
  else if (id.length > 200) problems.push('The name is too long.');
  if (form.pricing.type === 'percentOfCurrent') {
    const percent = form.pricing.percent.trim();
    if (!isDecimalString(percent) || compareDecimal(percent, '0') <= 0 || compareDecimal(percent, '100') >= 0) {
      problems.push('The offer price is a percentage of the current price above 0 and below 100.');
    }
  } else {
    const built = inAppPricing(form, store);
    if ('error' in built) problems.push(`${built.error}.`);
  }
  if (store === 'apple' && form.eligibilities.length === 0) problems.push('Choose at least one group of customers.');
  if (store === 'google') {
    const end = form.endTime.trim();
    if (end && !isRfc3339Timestamp(end)) problems.push('The end time must be an RFC 3339 timestamp such as 2027-01-31T00:00:00Z.');
    const limit = form.redemptionLimit.trim();
    if (limit && !(/^\d+$/.test(limit) && Number(limit) >= 1 && Number(limit) <= MAX_PLAY_REDEMPTION_LIMIT)) {
      problems.push(`The redemption limit is a whole number from 1 to ${MAX_PLAY_REDEMPTION_LIMIT}, or empty for unlimited.`);
    }
  }
  return problems;
}

/** The plan route's create body; call only when inAppOfferFormProblems is empty */
export function inAppOfferCreateRequest(form: InAppOfferForm, store: InAppStore): { action: 'create'; [field: string]: unknown } {
  const built = inAppPricing(form, store);
  if ('error' in built) throw new Error(built.error);
  const { pricing } = built;
  if (store === 'apple') {
    // Same order as APPLE_IAP_OFFER_CODE_ELIGIBILITIES, whatever order they were ticked in
    const eligibilities = APPLE_IAP_OFFER_CODE_ELIGIBILITIES.filter((e) => form.eligibilities.includes(e));
    return { action: 'create', id: form.id.trim(), pricing, eligibilities };
  }
  const end = form.endTime.trim();
  const limit = form.redemptionLimit.trim();
  return {
    action: 'create',
    id: form.id.trim(),
    pricing,
    state: form.state,
    ...(end ? { endTime: end } : {}),
    ...(limit ? { redemptionLimit: Number(limit) } : {}),
  };
}

const money = (amount: string | null | undefined, currency: string) => (amount ? `${amount} ${currency}` : '-');

/**
 * One review line per priced territory: current price -> offer price (Play:
 * with the amount off). A strategy offer's lines also say how each territory
 * was priced (computed price, multiplier and its source, flags) and mark PPP fills.
 */
export function inAppOfferReviewChanges(entry: InAppOfferPlanEntry): ReviewChange[] {
  return entry.rows
    .filter((row) => row.offerPrice !== null)
    .map((row) => {
      const notes = [...(isPppFill(entry.strategy, row.territory) ? ['PPP fill'] : []), ...(row.discount ? [`${row.discount} ${row.currency} off`] : row.flags.length ? [row.flags.join(', ')] : [])];
      const detail = strategyDetail(entry.strategy, row.territory, { amount: row.target, currency: row.currency }, row.discount ? row.flags : []);
      return {
        id: row.territory,
        label: row.territory,
        before: money(row.currentPrice, row.currency),
        after: money(row.offerPrice, row.currency),
        beforeAmount: row.currentPrice ? Number(row.currentPrice) : null,
        afterAmount: row.offerPrice ? Number(row.offerPrice) : null,
        ...(notes.length ? { note: notes.join(' · ') } : {}),
        ...(detail ? { detail } : {}),
      };
    });
}

/** A lifecycle plan's one line: state before -> after */
export function inAppOfferStateChange(entry: InAppOfferPlanEntry): ReviewChange | null {
  const label = (s: InAppOfferPlanEntry['before']) =>
    !s ? 'none' : s.kind === APPLE_IAP_OFFER_CODE_KIND ? ((s as AppleIapOfferCodeState).active ? 'Active' : 'Inactive') : (s as PlayOneTimeOfferState).state;
  if (!entry.before || !entry.after) return null;
  const before = label(entry.before);
  const after = label(entry.after);
  return before === after ? null : { id: entry.key, label: entry.key, before, after };
}

/**
 * Whether undoing the run's plan deletes something, so its `apply` needs
 * --force-delete: a Play create made as a draft, or one that didn't finish
 * (undo deletes the draft it may have left). App Store offer codes are never
 * deleted (undo deactivates them).
 */
export function inAppUndoNeedsForce(changeSet: ChangeSet, run: ApplyRun | undefined): boolean {
  return changeSet.ops.some((op) => {
    if (op.kind !== 'createOffer' || op.target.product.platform !== 'google' || !('offer' in op.target)) return false;
    const after = (op as { after?: { state?: string } | null }).after;
    const record = run?.ops.find((r) => r.opId === op.id);
    return after?.state === 'DRAFT' || record?.status === 'failed';
  });
}

export interface InAppOfferSummary {
  key: string;
  status: string;
  statusVariant: 'success' | 'secondary' | 'outline';
  details: string[];
  /** Region / territory -> what the offer charges there */
  prices: Array<{ territory: string; text: string }>;
  /** Read problems: such an offer is view-only */
  problems: string[];
  canActivate: boolean;
  canDeactivate: boolean;
}

const PLAY_STATUS: Record<string, { label: string; variant: InAppOfferSummary['statusVariant'] }> = {
  ACTIVE: { label: 'Active', variant: 'success' },
  DRAFT: { label: 'Draft', variant: 'outline' },
  INACTIVE: { label: 'Inactive', variant: 'secondary' },
};

/** How an offer reads in the card. An offer with read problems gets no actions. */
export function summarizeInAppOffer(offer: StoreOffer): InAppOfferSummary {
  const problems = storeOfferProblems(offer);
  const readable = problems.length === 0;
  const state = offer.inApp?.offer;
  if (state?.kind === APPLE_IAP_OFFER_CODE_KIND) {
    return {
      key: offer.key,
      status: state.active ? 'Active' : 'Inactive',
      statusVariant: state.active ? 'success' : 'secondary',
      details: [`For: ${state.eligibilities.map((e) => ELIGIBILITY_LABELS[e]).join(', ') || 'nobody'}`, `${Object.keys(state.prices).length} territories`],
      prices: Object.entries(state.prices)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([territory, p]) => ({ territory, text: money(p.amount, p.currency) })),
      problems,
      canActivate: readable && !state.active,
      canDeactivate: readable && state.active,
    };
  }
  if (state) {
    const status = PLAY_STATUS[state.state] ?? { label: state.state, variant: 'outline' as const };
    const details = [`${Object.keys(state.regions).length} regions`, `Redemption limit: ${state.redemptionLimit ?? 'unlimited'}`];
    if (state.startTime) details.push(`Starts ${state.startTime}`);
    if (state.endTime) details.push(`Ends ${state.endTime}`);
    if (state.tags.length) details.push(`Tags: ${state.tags.join(', ')}`);
    return {
      key: offer.key,
      status: status.label,
      statusVariant: status.variant,
      details,
      prices: Object.keys(state.regions)
        .sort()
        .map((territory) => ({ territory, text: describePlayOneTimeRegionPrice(state.regions[territory]) })),
      problems,
      canActivate: readable && state.state !== 'ACTIVE',
      canDeactivate: readable && state.state === 'ACTIVE',
    };
  }
  return { key: offer.key, status: 'Unreadable', statusVariant: 'outline', details: [], prices: [], problems: problems.length ? problems : ['not read'], canActivate: false, canDeactivate: false };
}
