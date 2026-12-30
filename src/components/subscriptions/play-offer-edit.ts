// The Google Play offer Edit form (PRI-250) as plain data: the form state an
// offer starts from, the plan request it turns into, and the review rows a
// plan's preview gives. Pure, so the dialog's wiring can be tested without a
// DOM.

import {
  describePlayRegionPrice,
  divideDecimal,
  isDecimalString,
  normalizeDecimal,
  type OfferPlanEntry,
  type PlayOfferState,
  type PlayScope,
  type PlayTargeting,
  type SpecRounding,
} from '@/lib/pricing';
import type { ReviewChange } from '@/components/pricing/review-summary';
import { initialStrategyForm, isPppFill, roundingField, strategyDetail, strategyRule, type StrategyForm, type StrategyRuleRequest } from '@/components/pricing/offer-pricing';

export type PhaseRuleType = 'keep' | 'percentOfCurrent' | 'fixed' | 'strategy' | 'play.relativeDiscount' | 'play.absoluteDiscount' | 'free';

export interface PhaseForm {
  type: PhaseRuleType;
  /** percentOfCurrent: percent of the base price over the phase */
  percent: string;
  /** relativeDiscount: percent taken off */
  percentOff: string;
  /** fixed: per-region offer prices; absoluteDiscount: per-region amounts off. Starts empty; empty = the region keeps its price. */
  amounts: Record<string, string>;
  /** percentOfCurrent and fixed: rounding before Play prices the target ("none": as typed / computed) */
  rounding: SpecRounding;
  /** strategy: the shared offer pricing picker's strategy (PRI-257) */
  strategy: StrategyForm;
}

export interface TargetingForm {
  type: PlayTargeting['type'];
  /** acquisition: anySubscriptionInApp | thisSubscription; upgrade: thisSubscription | specific */
  scope: 'anySubscriptionInApp' | 'thisSubscription' | 'specific';
  specificSubscription: string;
  billingPeriodDuration: string;
  oncePerUser: boolean;
}

export interface PlayOfferEditForm {
  phases: PhaseForm[];
  /** Comma or space separated region codes of the base plan to add */
  addRegions: string;
  /** Comma or space separated tags */
  tags: string;
  allowTagRemoval: boolean;
  targeting: TargetingForm;
  /** RFC 3339 (UTC), empty = none */
  startTime: string;
  endTime: string;
}

/** The body of POST /api/subscriptions/[id]/offers/plan */
export type PlayOfferPlanRequest =
  | {
      action: 'edit';
      basePlanId: string;
      offerId: string;
      phases?: Array<
        | { type: 'keep' }
        | { type: 'percentOfCurrent'; percent: string; rounding?: Exclude<SpecRounding, 'none'> }
        | { type: 'fixed'; prices: Record<string, string>; rounding?: Exclude<SpecRounding, 'none'> }
        | StrategyRuleRequest
        | { type: 'play.relativeDiscount'; fraction: string }
        | { type: 'play.absoluteDiscount'; amounts: Record<string, string> }
        | { type: 'free' }
      >;
      addRegions?: string[];
      tags?: string[];
      allowTagRemoval?: boolean;
      targeting?: PlayTargeting;
      startTime?: string | null;
      endTime?: string | null;
    }
  | { action: 'activate' | 'deactivate'; basePlanId: string; offerId: string };

/** Whether every region of a phase is free (a free trial: it stays free) */
export function isFreePhase(phase: PlayOfferState['phases'][number]): boolean {
  const configs = Object.values(phase.regions);
  return configs.length > 0 && configs.every((c) => c.type === 'free');
}

/** The rules a phase can take: a free phase stays free, a priced one can't become free */
export function phaseRuleTypes(phase: PlayOfferState['phases'][number]): PhaseRuleType[] {
  return isFreePhase(phase) ? ['keep', 'free'] : ['keep', 'percentOfCurrent', 'fixed', 'strategy', 'play.relativeDiscount', 'play.absoluteDiscount'];
}

export const PHASE_RULE_LABELS: Record<PhaseRuleType, string> = {
  keep: 'Keep current prices',
  percentOfCurrent: '% of base price',
  fixed: 'Fixed price per region',
  strategy: 'Index strategy (PPP, Big Mac, ...)',
  'play.relativeDiscount': '% off (relative discount)',
  'play.absoluteDiscount': 'Amount off per region',
  free: 'Free',
};

function targetingForm(t: PlayTargeting): TargetingForm {
  const blank: TargetingForm = { type: t.type, scope: 'thisSubscription', specificSubscription: '', billingPeriodDuration: '', oncePerUser: false };
  if (t.type === 'developerDetermined') return blank;
  const scope = typeof t.scope === 'string' ? t.scope : 'specific';
  const specificSubscription = typeof t.scope === 'string' ? '' : t.scope.specificSubscriptionInApp;
  if (t.type === 'acquisition') return { ...blank, scope, specificSubscription };
  return { ...blank, scope, specificSubscription, billingPeriodDuration: t.billingPeriodDuration ?? '', oncePerUser: t.oncePerUser === true };
}

/** The form an offer's Edit starts from: every phase kept, its tags, eligibility and times as they are */
export function initialEditForm(offer: PlayOfferState): PlayOfferEditForm {
  return {
    phases: offer.phases.map(() => ({
      type: 'keep',
      percent: '50',
      percentOff: '50',
      // Empty: a region's current config (a price, an amount off, perhaps in a currency Play no longer bills it in) is shown
      // beside the field, never prefilled, so a changed pricing type can't send it as the other kind (PRI-254 review)
      amounts: {},
      rounding: 'none',
      // Base territory: US when the offer has it, else its first region
      strategy: initialStrategyForm('google', 'US' in offer.regions ? 'US' : (Object.keys(offer.regions).sort()[0] ?? 'US')),
    })),
    addRegions: '',
    tags: offer.tags.join(', '),
    allowTagRemoval: false,
    targeting: targetingForm(offer.targeting),
    startTime: offer.startTime ?? '',
    endTime: offer.endTime ?? '',
  };
}

function words(text: string): string[] {
  return text
    .split(/[\s,]+/)
    .map((w) => w.trim())
    .filter(Boolean);
}

/** The regions of the edit's added regions, upper-cased */
export function addedRegions(form: PlayOfferEditForm): string[] {
  return [...new Set(words(form.addRegions).map((r) => r.toUpperCase()))];
}

/** Regions a per-region table shows for a phase: the offer's and the added ones */
export function phaseTableRegions(offer: PlayOfferState, form: PlayOfferEditForm): string[] {
  return [...new Set([...Object.keys(offer.regions), ...addedRegions(form)])].sort();
}

function scopeOf(form: TargetingForm): PlayScope {
  return form.scope === 'specific' ? { specificSubscriptionInApp: form.specificSubscription.trim() } : form.scope;
}

export function targetingOf(form: TargetingForm): PlayTargeting {
  switch (form.type) {
    case 'developerDetermined':
      return { type: 'developerDetermined' };
    case 'acquisition':
      return { type: 'acquisition', scope: scopeOf(form) };
    case 'upgrade':
      return {
        type: 'upgrade',
        scope: scopeOf(form),
        ...(form.billingPeriodDuration.trim() ? { billingPeriodDuration: form.billingPeriodDuration.trim() } : {}),
        ...(form.oncePerUser ? { oncePerUser: true } : {}),
      };
  }
}

function amountsOf(form: PhaseForm, regions: string[]): Record<string, string> | string {
  const out: Record<string, string> = {};
  for (const region of regions) {
    const value = (form.amounts[region] ?? '').trim();
    if (!value) continue;
    if (!isDecimalString(value)) return `${region}: "${value}" is not an amount such as 4.99`;
    out[region] = normalizeDecimal(value);
  }
  return Object.keys(out).length ? out : 'give at least one region an amount';
}

/**
 * The plan request for an edit, or the first problem with the form. Times
 * are sent only when changed (empty clears one); tags and eligibility are
 * always sent (the plan compares them with the offer's).
 */
export function editRequest(offer: PlayOfferState, basePlanId: string, form: PlayOfferEditForm): { request: PlayOfferPlanRequest } | { error: string } {
  const regions = phaseTableRegions(offer, form);
  const phases: NonNullable<Extract<PlayOfferPlanRequest, { action: 'edit' }>['phases']> = [];
  for (let i = 0; i < form.phases.length; i++) {
    const p = form.phases[i];
    const label = `Phase ${i + 1}`;
    switch (p.type) {
      case 'keep':
      case 'free':
        phases.push({ type: p.type });
        break;
      case 'percentOfCurrent':
        if (!/^\d+(\.\d{1,4})?$/.test(p.percent.trim())) return { error: `${label}: the percent is a number such as 50` };
        phases.push({ type: 'percentOfCurrent', percent: p.percent.trim(), ...roundingField(p.rounding) });
        break;
      case 'strategy': {
        const built = strategyRule(p.strategy);
        if ('error' in built) return { error: `${label}: ${built.error}` };
        phases.push(built.rule);
        break;
      }
      case 'play.relativeDiscount':
        if (!/^\d+(\.\d{1,2})?$/.test(p.percentOff.trim())) return { error: `${label}: the percent off is a number such as 50` };
        phases.push({ type: 'play.relativeDiscount', fraction: divideDecimal(p.percentOff.trim(), '100', 4) });
        break;
      case 'fixed':
      case 'play.absoluteDiscount': {
        const amounts = amountsOf(p, regions);
        if (typeof amounts === 'string') return { error: `${label}: ${amounts}` };
        phases.push(p.type === 'fixed' ? { type: 'fixed', prices: amounts, ...roundingField(p.rounding) } : { type: 'play.absoluteDiscount', amounts });
        break;
      }
    }
  }
  const add = addedRegions(form);
  const badRegion = add.find((r) => !/^[A-Z]{2}$/.test(r));
  if (badRegion) return { error: `"${badRegion}" is not a region code such as GB` };
  const targeting = targetingOf(form.targeting);
  if (targeting.type !== 'developerDetermined' && typeof targeting.scope !== 'string' && !targeting.scope.specificSubscriptionInApp) {
    return { error: 'Eligibility: name the subscription (its product ID)' };
  }
  const time = (value: string, was: string | undefined): string | null | undefined => {
    const v = value.trim();
    if (v === (was ?? '')) return undefined;
    return v === '' ? null : v;
  };
  const startTime = time(form.startTime, offer.startTime);
  const endTime = time(form.endTime, offer.endTime);
  return {
    request: {
      action: 'edit',
      basePlanId,
      offerId: offer.key,
      ...(phases.some((p) => p.type !== 'keep') ? { phases } : {}),
      ...(add.length ? { addRegions: add } : {}),
      tags: [...new Set(words(form.tags))],
      ...(form.allowTagRemoval ? { allowTagRemoval: true } : {}),
      targeting,
      ...(startTime !== undefined ? { startTime } : {}),
      ...(endTime !== undefined ? { endTime } : {}),
    },
  };
}

/** Tags the form removes from the offer (they need consent) */
export function removedTags(offer: PlayOfferState, form: PlayOfferEditForm): string[] {
  const kept = new Set(words(form.tags));
  return offer.tags.filter((t) => !kept.has(t));
}

function amountOf(price: { type: string; amount?: string } | null): number | null {
  return price && price.type === 'price' && price.amount !== undefined ? Number(price.amount) : null;
}

/**
 * The plan's per-region offer price changes as review rows ("GB · phase 2"
 * for a two-phase offer). Numbers only for fixed prices in the same currency,
 * so discounts aren't counted as increases or decreases.
 */
export function playOfferReviewChanges(entry: OfferPlanEntry, phaseCount: number): ReviewChange[] {
  const strategy = entry.strategy;
  const strategyPhase = strategy?.phase ?? 1;
  const rows = new Map((entry.play?.rows ?? []).map((r) => [`${r.region}-${r.phase ?? 1}`, r]));
  return (entry.play?.changes ?? []).map(({ region, phase, before, after }) => {
    const same = before && after && before.type === 'price' && after.type === 'price' && before.currency === after.currency;
    // A strategy-priced phase: how the region was priced (computed price, multiplier, source, warnings), PPP fills marked
    const priced = strategy && phase === strategyPhase;
    const row = rows.get(`${region}-${phase}`);
    const detail = priced
      ? strategyDetail(strategy, region, row?.exactTarget ? { amount: row.exactTarget, currency: row.currency } : undefined, row?.flags.filter((f) => f.severity === 'warning').map((f) => f.message) ?? [])
      : undefined;
    return {
      ...(priced && isPppFill(strategy, region) ? { note: 'PPP fill' } : {}),
      ...(detail ? { detail } : {}),
      id: `${region}-${phase}`,
      label: phaseCount > 1 ? `${region} · phase ${phase}` : region,
      before: before ? describePlayRegionPrice(before) : 'none',
      after: after ? describePlayRegionPrice(after) : 'none',
      beforeAmount: same ? amountOf(before) : null,
      afterAmount: same ? amountOf(after) : null,
    };
  });
}
