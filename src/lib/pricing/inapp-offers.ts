// Offers on in-app purchases (one-time products) in the core: the plan-file
// form of a Google Play one-time product offer and of an App Store in-app
// purchase offer code, the ops that create and change them, and the pure
// rules the executor uses to apply them idempotently. Framework-free, like the
// rest of the core.
//
// Google Play: monetization.onetimeproducts.purchaseOptions.offers (Android
// Publisher v3, discovery revision 20261216). An offer extends one purchase
// option of a one-time product and is found by its offerId. Only discounted
// offers are modelled (pre-order and game reward offers are read as
// unsupported and never written). Each region has an availability and
// exactly one of: no override (the purchase option's price), a relative
// discount (a fraction taken off) or an absolute discount (an amount taken
// off). There is no fixed offer price: plans write a target price as the
// amount off the region's purchase option price (board decision, PRI-253).
//
// App Store: inAppPurchaseOfferCodes (App Store Connect API 4.6.1), for
// consumables, non-consumables and non-renewing subscriptions. An offer code
// has a name, customer eligibilities, an active flag and one price point per
// territory. Its prices can't be changed after create and it can't be
// deleted (the update takes `active` only; the API has no DELETE). PricingKit
// never creates custom or one-time-use code batches and never handles code
// values (board decision, PRI-253): codes are generated in App Store Connect.
//
// Anything a store returns that this model can't hold is reported as a
// problem by the reader, and such an offer is never written to.

import { z } from 'zod';
import { compareDecimal, type Decimal } from './decimal';
import { productKey, type Platform, type ProductRef } from './model';
import type { OfferTerritoryPrice, StoreOffer } from './offers';
import { isRfc3339Timestamp, MAX_PLAY_OFFER_TAGS, PLAY_OFFER_ID_PATTERN, PLAY_OFFER_TAG_PATTERN, playOfferTagSchema, playOfferWindowChanges, trimPercent } from './play-offers';
import { canonicalJson, currencySchema, decimalSchema, fnv1a64, productRefSchema, territorySchema } from './refs';

// ---------------------------------------------------------------------------
// Kinds and limits

export const PLAY_ONE_TIME_OFFER_KIND = 'play.oneTimeOffer' as const;
export const APPLE_IAP_OFFER_CODE_KIND = 'apple.iapOfferCode' as const;
export const IN_APP_OFFER_KINDS = [APPLE_IAP_OFFER_CODE_KIND, PLAY_ONE_TIME_OFFER_KIND] as const;
export type InAppOfferKind = (typeof IN_APP_OFFER_KINDS)[number];

export function isInAppOfferKind(kind: unknown): kind is InAppOfferKind {
  return typeof kind === 'string' && (IN_APP_OFFER_KINDS as readonly string[]).includes(kind);
}

/** OneTimeProductDiscountedOffer.redemptionLimit: unset or 0 = unlimited, else 1..50 */
export const MAX_PLAY_REDEMPTION_LIMIT = 50;

/** The states a discounted one-time product offer can be in (CANCELLED is for pre-orders only) */
export const PLAY_ONE_TIME_OFFER_STATES = ['DRAFT', 'ACTIVE', 'INACTIVE'] as const;
export type PlayOneTimeOfferStatus = (typeof PLAY_ONE_TIME_OFFER_STATES)[number];

export const PLAY_ONE_TIME_AVAILABILITIES = ['AVAILABLE', 'NO_LONGER_AVAILABLE'] as const;
export type PlayOneTimeAvailability = (typeof PLAY_ONE_TIME_AVAILABILITIES)[number];

/** InAppPurchaseOfferCode.customerEligibilities */
export const APPLE_IAP_OFFER_CODE_ELIGIBILITIES = ['NON_SPENDER', 'ACTIVE_SPENDER', 'CHURNED_SPENDER'] as const;
export type AppleIapOfferCodeEligibility = (typeof APPLE_IAP_OFFER_CODE_ELIGIBILITIES)[number];

// ---------------------------------------------------------------------------
// The model

/** One region's offer price: exactly one of Play's three options */
export type PlayOneTimeRegionPrice =
  /** noOverride: the purchase option's own price */
  | { type: 'noOverride' }
  /** relativeDiscount: fraction (0..1, exclusive) taken off the purchase option price; Play rounds the result */
  | { type: 'relativeDiscount'; fraction: Decimal }
  /** absoluteDiscount: amount taken off the purchase option price, in the region's currency */
  | { type: 'absoluteDiscount'; currency: string; amount: Decimal };

export interface PlayOneTimeOfferRegion {
  availability: PlayOneTimeAvailability;
  price: PlayOneTimeRegionPrice;
}

/** A discounted Google Play one-time product offer as a plan sees it */
export interface PlayOneTimeOfferState {
  kind: typeof PLAY_ONE_TIME_OFFER_KIND;
  /** offerId */
  key: string;
  state: PlayOneTimeOfferStatus;
  /** discountedOffer.startTime / endTime (RFC 3339); absent = not set */
  startTime?: string;
  endTime?: string;
  /** discountedOffer.redemptionLimit 1..50; absent = unlimited (Play's unset or 0) */
  redemptionLimit?: number;
  /** offerTags, sorted and unique */
  tags: string[];
  /** regionalPricingAndAvailabilityConfigs per alpha-2 region */
  regions: Record<string, PlayOneTimeOfferRegion>;
}

/** An App Store in-app purchase offer code as a plan sees it */
export interface AppleIapOfferCodeState {
  kind: typeof APPLE_IAP_OFFER_CODE_KIND;
  /** The offer code's name (its key; unique per in-app purchase) */
  key: string;
  /** customerEligibilities, sorted and unique */
  eligibilities: AppleIapOfferCodeEligibility[];
  /** Whether new redemptions are allowed */
  active: boolean;
  /** alpha-2 keyed; each names an in-app purchase price point */
  prices: Record<string, OfferTerritoryPrice>;
}

export type InAppOfferState = PlayOneTimeOfferState | AppleIapOfferCodeState;

/** What a StoreOffer of an in-app purchase carries besides the generic fields */
export interface InAppStoreOfferDetails {
  /** Play product ID, or the App Store in-app purchase resource ID */
  productId: string;
  /** Play: the purchase option the offer extends */
  purchaseOptionId?: string;
  /** The offer as read. Check StoreOffer.problems / territoryProblems before trusting it. */
  offer: InAppOfferState;
}

// ---------------------------------------------------------------------------
// Schemas

const fractionSchema = decimalSchema.refine((v) => compareDecimal(v, '0') > 0 && compareDecimal(v, '1') < 0, {
  message: 'relativeDiscount must be a fraction above 0 and below 1 ("0.25" = 25% off)',
});
const timestampSchema = (field: string) => z.string().refine(isRfc3339Timestamp, { message: `${field} must be an RFC 3339 timestamp` });

export const playOneTimeRegionPriceSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('noOverride') }).strict(),
  z.object({ type: z.literal('relativeDiscount'), fraction: fractionSchema }).strict(),
  z.object({ type: z.literal('absoluteDiscount'), currency: currencySchema, amount: decimalSchema }).strict(),
]);

export const playOneTimeOfferStateSchema = z
  .object({
    kind: z.literal(PLAY_ONE_TIME_OFFER_KIND),
    key: z.string().min(1).max(200),
    state: z.enum(PLAY_ONE_TIME_OFFER_STATES),
    startTime: timestampSchema('startTime').optional(),
    endTime: timestampSchema('endTime').optional(),
    redemptionLimit: z.number().int().min(1).max(MAX_PLAY_REDEMPTION_LIMIT).optional(),
    tags: z.array(playOfferTagSchema).max(MAX_PLAY_OFFER_TAGS),
    regions: z.record(territorySchema, z.object({ availability: z.enum(PLAY_ONE_TIME_AVAILABILITIES), price: playOneTimeRegionPriceSchema }).strict()),
  })
  .strict();

const iapOfferPriceSchema = z
  .object({
    currency: currencySchema,
    amount: decimalSchema,
    pricePointId: z.string().min(1).optional(),
    proceeds: decimalSchema.optional(),
    free: z.literal(true).optional(),
  })
  .strict();

export const appleIapOfferCodeStateSchema = z
  .object({
    kind: z.literal(APPLE_IAP_OFFER_CODE_KIND),
    key: z.string().min(1).max(200),
    eligibilities: z.array(z.enum(APPLE_IAP_OFFER_CODE_ELIGIBILITIES)).min(1),
    active: z.boolean(),
    prices: z.record(territorySchema, iapOfferPriceSchema),
  })
  .strict();

export const inAppOfferStateSchema = z.union([playOneTimeOfferStateSchema, appleIapOfferCodeStateSchema]);

// ---------------------------------------------------------------------------
// Problems a valid state can still have (the schema can't express them)

function listOf(items: string[], max = 8): string {
  return items.length > max ? `${items.slice(0, max).join(', ')} and ${items.length - max} more` : items.join(', ');
}

/** Rules every in-app offer state meets */
export function inAppOfferStateProblems(state: InAppOfferState): string[] {
  const problems: string[] = [];
  if (state.kind === PLAY_ONE_TIME_OFFER_KIND) {
    if (Object.keys(state.regions).length === 0) problems.push('a Play one-time product offer needs at least one region');
    for (const [region, config] of Object.entries(state.regions)) {
      if (config.price.type === 'absoluteDiscount' && compareDecimal(config.price.amount, '0') <= 0) problems.push(`${region}: absoluteDiscount must be above 0`);
    }
    if (new Set(state.tags).size !== state.tags.length) problems.push('offer tags must be unique');
    for (const tag of state.tags) if (!PLAY_OFFER_TAG_PATTERN.test(tag)) problems.push(`offer tag "${tag}" must start with a lower-case letter and have lower-case letters, digits and hyphens only (at most 20)`);
    if (state.tags.some((t, i) => i > 0 && state.tags[i - 1] > t)) problems.push('offer tags must be sorted');
    if (state.startTime && state.endTime && Date.parse(state.endTime) <= Date.parse(state.startTime)) problems.push('endTime must be after startTime');
    return problems;
  }
  const territories = Object.keys(state.prices);
  if (territories.length === 0) problems.push('an offer code needs at least one territory price');
  for (const t of territories) {
    const p = state.prices[t];
    if (p.free || !p.pricePointId) problems.push(`${t} must name an in-app purchase price point (pricePointId)`);
  }
  if (new Set(state.eligibilities).size !== state.eligibilities.length) problems.push('customer eligibilities must be unique');
  if (state.eligibilities.some((e, i) => i > 0 && state.eligibilities[i - 1] > e)) problems.push('customer eligibilities must be sorted');
  return problems;
}

// ---------------------------------------------------------------------------
// Comparing

function sameInstant(a: string | undefined, b: string | undefined): boolean {
  if (a === undefined || b === undefined) return a === b;
  return a === b || Date.parse(a) === Date.parse(b);
}

export function samePlayOneTimeRegionPrice(a: PlayOneTimeRegionPrice | undefined, b: PlayOneTimeRegionPrice | undefined): boolean {
  if (!a || !b) return !a && !b;
  if (a.type !== b.type) return false;
  if (a.type === 'noOverride') return true;
  if (a.type === 'relativeDiscount') return compareDecimal(a.fraction, (b as typeof a).fraction) === 0;
  const y = b as typeof a;
  return a.currency === y.currency && compareDecimal(a.amount, y.amount) === 0;
}

function sameIapPrice(a: OfferTerritoryPrice | undefined, b: OfferTerritoryPrice | undefined): boolean {
  if (!a || !b) return !a && !b;
  if (a.pricePointId && b.pricePointId) return a.pricePointId === b.pricePointId;
  return a.currency === b.currency && compareDecimal(a.amount, b.amount) === 0;
}

/** Regions / territories whose price (or availability) differs between two states of the same kind */
export function changedInAppOfferRegions(a: InAppOfferState, b: InAppOfferState): string[] {
  if (a.kind === PLAY_ONE_TIME_OFFER_KIND && b.kind === PLAY_ONE_TIME_OFFER_KIND) {
    return [...new Set([...Object.keys(a.regions), ...Object.keys(b.regions)])]
      .filter((r) => a.regions[r]?.availability !== b.regions[r]?.availability || !samePlayOneTimeRegionPrice(a.regions[r]?.price, b.regions[r]?.price))
      .sort();
  }
  if (a.kind === APPLE_IAP_OFFER_CODE_KIND && b.kind === APPLE_IAP_OFFER_CODE_KIND) {
    return [...new Set([...Object.keys(a.prices), ...Object.keys(b.prices)])].filter((t) => !sameIapPrice(a.prices[t], b.prices[t])).sort();
  }
  return [];
}

/** A top-level OneTimeProductOffer field an updateMask names */
export type PlayOneTimeOfferField = 'regionalPricingAndAvailabilityConfigs' | 'offerTags' | 'discountedOffer';

/** Top-level fields that differ between two Play one-time offer states (an update's updateMask) */
export function changedPlayOneTimeOfferFields(a: PlayOneTimeOfferState, b: PlayOneTimeOfferState): PlayOneTimeOfferField[] {
  const fields: PlayOneTimeOfferField[] = [];
  if (changedInAppOfferRegions(a, b).length > 0) fields.push('regionalPricingAndAvailabilityConfigs');
  if (canonicalJson([...a.tags].sort()) !== canonicalJson([...b.tags].sort())) fields.push('offerTags');
  if (!sameInstant(a.startTime, b.startTime) || !sameInstant(a.endTime, b.endTime) || (a.redemptionLimit ?? 0) !== (b.redemptionLimit ?? 0)) fields.push('discountedOffer');
  return fields;
}

/** Everything an offer is, its state (Play) or active flag (App Store) aside */
export function sameInAppOfferContent(a: InAppOfferState, b: InAppOfferState): boolean {
  if (a.kind !== b.kind || a.key !== b.key) return false;
  if (a.kind === PLAY_ONE_TIME_OFFER_KIND) return changedPlayOneTimeOfferFields(a, b as PlayOneTimeOfferState).length === 0;
  const y = b as AppleIapOfferCodeState;
  return changedInAppOfferRegions(a, y).length === 0 && canonicalJson([...a.eligibilities].sort()) === canonicalJson([...y.eligibilities].sort());
}

/** Is the offer's lifecycle where `expected` says? (Play state, App Store active flag) */
function sameLifecycle(a: InAppOfferState, b: InAppOfferState): boolean {
  if (a.kind === PLAY_ONE_TIME_OFFER_KIND) return a.state === (b as PlayOneTimeOfferState).state;
  return a.active === (b as AppleIapOfferCodeState).active;
}

export function inAppOfferStateMatches(observed: InAppOfferState, expected: InAppOfferState): boolean {
  return sameInAppOfferContent(observed, expected) && sameLifecycle(observed, expected);
}

// ---------------------------------------------------------------------------
// Describing

export function describePlayOneTimeRegionPrice(config: PlayOneTimeOfferRegion | undefined): string {
  if (!config) return '-';
  const price = config.price;
  const text = price.type === 'noOverride' ? 'purchase option price' : price.type === 'relativeDiscount' ? `${trimPercent(price.fraction)}% off` : `${price.amount} ${price.currency} off`;
  return config.availability === 'AVAILABLE' ? text : `${text} (no longer available)`;
}

export function inAppOfferKindLabel(kind: InAppOfferKind): string {
  return kind === PLAY_ONE_TIME_OFFER_KIND ? 'Play one-time product offer' : 'in-app purchase offer code';
}

/** "Starts ... / Ends ... / Redemption limit 5" lines and the like, for review screens */
export function describeInAppOfferChanges(before: InAppOfferState | null, after: InAppOfferState | null): string[] {
  const lines: string[] = [];
  const a = before ?? undefined;
  const b = after ?? undefined;
  if ((a ?? b)?.kind === PLAY_ONE_TIME_OFFER_KIND) {
    const x = a as PlayOneTimeOfferState | undefined;
    const y = b as PlayOneTimeOfferState | undefined;
    lines.push(...playOfferWindowChanges(x ?? null, y ?? null));
    if ((x?.redemptionLimit ?? 0) !== (y?.redemptionLimit ?? 0)) lines.push(`redemptionLimit: ${x?.redemptionLimit ?? 'unlimited'} -> ${y?.redemptionLimit ?? 'unlimited'}`);
    if (x && y && x.state !== y.state) lines.push(`state: ${x.state} -> ${y.state}`);
  } else {
    const x = a as AppleIapOfferCodeState | undefined;
    const y = b as AppleIapOfferCodeState | undefined;
    if (x && y && x.active !== y.active) lines.push(`active: ${x.active} -> ${y.active}`);
  }
  return lines;
}

// ---------------------------------------------------------------------------
// Ops

/**
 * createOffer      - create the offer (Play: as DRAFT, then activate when `after.state` is ACTIVE)
 * updateOffer      - Play: patch regions, tags, times or redemption limit (updateMask = changed fields)
 * activateOffer    - Play: DRAFT or INACTIVE -> ACTIVE; App Store: active false -> true
 * deactivateOffer  - Play: ACTIVE -> INACTIVE; App Store: active true -> false
 * deleteOffer      - Play: delete a DRAFT offer (irreversible, needs force). App Store offer codes can't be deleted.
 */
export const IN_APP_OFFER_OP_KINDS = ['createOffer', 'updateOffer', 'activateOffer', 'deactivateOffer', 'deleteOffer'] as const;
export type InAppOfferOpKind = (typeof IN_APP_OFFER_OP_KINDS)[number];

export interface InAppOfferOp {
  id: string;
  kind: InAppOfferOpKind;
  platform: Platform;
  /** product: the in-app purchase (App Store: resource ID; Play: product ID + purchase option) */
  target: { product: ProductRef; offer: { kind: InAppOfferKind; key: string } };
  before: InAppOfferState | null;
  after: InAppOfferState | null;
  /** Play: regionsVersion.version sent with create and update (Play requires it); planned, so it is reviewed */
  regionsVersion?: string;
  idempotencyKey: string;
  note?: string;
  /** Never set: offers on in-app purchases have no sync rules, so nothing depends on base-price ops */
  dependsOn?: undefined;
}

export const inAppOfferOpSchema = z
  .object({
    id: z.string().min(1),
    kind: z.enum(IN_APP_OFFER_OP_KINDS),
    platform: z.enum(['apple', 'google']),
    target: z
      .object({
        product: productRefSchema,
        offer: z.object({ kind: z.enum(IN_APP_OFFER_KINDS), key: z.string().min(1).max(200) }).strict(),
      })
      .strict(),
    before: inAppOfferStateSchema.nullable(),
    after: inAppOfferStateSchema.nullable(),
    regionsVersion: z.string().min(1).max(40).optional(),
    idempotencyKey: z.string().min(1),
    note: z.string().optional(),
  })
  .strict();

export function inAppOfferTargetKey(op: Pick<InAppOfferOp, 'target'>): string {
  return `${productKey(op.target.product)}|${op.target.offer.kind}|${op.target.offer.key}`;
}

/** Deterministic key for "this change": op kind, product, offer and a hash of the end state (the deleted state for deleteOffer) */
export function computeInAppOfferIdempotencyKey(op: Pick<InAppOfferOp, 'kind' | 'target' | 'before' | 'after'>): string {
  const subject = op.kind === 'deleteOffer' ? op.before : op.after;
  return [op.kind, inAppOfferTargetKey(op), fnv1a64(canonicalJson(subject ?? null))].join('|');
}

function regionCount(state: InAppOfferState | null): number {
  if (!state) return 0;
  return Object.keys(state.kind === PLAY_ONE_TIME_OFFER_KIND ? state.regions : state.prices).length;
}

export function describeInAppOfferOp(op: InAppOfferOp): string {
  const state = op.after ?? op.before;
  const unit = op.target.offer.kind === PLAY_ONE_TIME_OFFER_KIND ? 'regions' : 'territories';
  return `${op.kind} ${inAppOfferKindLabel(op.target.offer.kind)} "${op.target.offer.key}" on ${productKey(op.target.product)} (${regionCount(state)} ${unit})`;
}

function checkState(where: string, state: InAppOfferState, op: InAppOfferOp, problems: string[]): void {
  if (state.kind !== op.target.offer.kind) problems.push(`${where}: offer kind ${state.kind} doesn't match the target (${op.target.offer.kind})`);
  if (state.key !== op.target.offer.key) problems.push(`${where}: offer key "${state.key}" doesn't match the target ("${op.target.offer.key}")`);
  for (const p of inAppOfferStateProblems(state)) problems.push(`${where}: ${p}`);
}

/** Problems with one in-app offer op; empty means valid */
export function checkInAppOfferOpRules(op: InAppOfferOp, appPlatform: Platform): string[] {
  const where = `op ${op.id}`;
  const problems: string[] = [];
  const product = op.target.product;
  const play = op.target.offer.kind === PLAY_ONE_TIME_OFFER_KIND;
  const platform: Platform = play ? 'google' : 'apple';
  if (op.platform !== platform || product.platform !== platform || product.type !== 'inapp') {
    problems.push(`${where}: a ${inAppOfferKindLabel(op.target.offer.kind)} belongs to a ${play ? 'Google Play one-time product' : 'App Store in-app purchase'}`);
  }
  if (play && product.platform === 'google' && product.type === 'inapp' && !product.purchaseOptionId) {
    problems.push(`${where}: a Play one-time product offer names the purchase option it extends (product.purchaseOptionId)`);
  }
  if (!play && product.platform === 'apple' && product.type === 'inapp' && !product.productId) {
    problems.push(`${where}: an App Store in-app purchase offer names the product ID (product.productId), so the in-app purchase can be found in the app's own list`);
  }
  if (appPlatform !== platform) problems.push(`${where}: ${platform === 'google' ? 'Google Play' : 'App Store'} offer op in a change set for an ${appPlatform} app`);
  if (play && !PLAY_OFFER_ID_PATTERN.test(op.target.offer.key)) problems.push(`${where}: offer ID "${op.target.offer.key}" must be lower-case letters, digits and hyphens (at most 63)`);
  if (op.before) checkState(`${where} before`, op.before, op, problems);
  if (op.after) checkState(`${where} after`, op.after, op, problems);
  const writes = op.kind === 'createOffer' || op.kind === 'updateOffer';
  if (play && writes && !op.regionsVersion) problems.push(`${where}: ${op.kind} needs regionsVersion (Play requires regionsVersion.version on create and update)`);
  if (!play && op.regionsVersion) problems.push(`${where}: regionsVersion is Google Play-only`);

  switch (op.kind) {
    case 'createOffer':
      if (op.before !== null || op.after === null) problems.push(`${where}: createOffer goes from no offer (before: null) to an offer`);
      else if (op.after.kind === PLAY_ONE_TIME_OFFER_KIND && op.after.state === 'INACTIVE') problems.push(`${where}: a new Play offer is DRAFT, or ACTIVE once activated; it can't be created INACTIVE`);
      else if (op.after.kind === APPLE_IAP_OFFER_CODE_KIND && !op.after.active) problems.push(`${where}: a new offer code is created active`);
      break;
    case 'updateOffer':
      if (!play) {
        problems.push(`${where}: Apple can't change an offer code's prices or eligibility (its update takes only \`active\`); create a new offer code and deactivate this one`);
        break;
      }
      if (!op.before || !op.after) {
        problems.push(`${where}: updateOffer needs before and after`);
        break;
      }
      if (!sameLifecycle(op.before, op.after)) problems.push(`${where}: updateOffer doesn't change the offer's state (use activateOffer or deactivateOffer)`);
      if (sameInAppOfferContent(op.before, op.after)) problems.push(`${where}: no changes`);
      break;
    case 'activateOffer':
    case 'deactivateOffer': {
      if (!op.before || !op.after) {
        problems.push(`${where}: ${op.kind} needs before and after`);
        break;
      }
      if (!sameInAppOfferContent(op.before, op.after)) problems.push(`${where}: ${op.kind} changes only the offer's state`);
      const activate = op.kind === 'activateOffer';
      if (op.before.kind === PLAY_ONE_TIME_OFFER_KIND && op.after.kind === PLAY_ONE_TIME_OFFER_KIND) {
        if (activate && (op.after.state !== 'ACTIVE' || op.before.state === 'ACTIVE')) problems.push(`${where}: activateOffer goes from DRAFT or INACTIVE to ACTIVE`);
        if (!activate && (op.after.state !== 'INACTIVE' || op.before.state !== 'ACTIVE')) problems.push(`${where}: deactivateOffer goes from ACTIVE to INACTIVE`);
      } else if (op.before.kind === APPLE_IAP_OFFER_CODE_KIND && op.after.kind === APPLE_IAP_OFFER_CODE_KIND) {
        if (op.before.active === activate || op.after.active !== activate) problems.push(`${where}: ${op.kind} sets active from ${!activate} to ${activate}`);
      }
      break;
    }
    case 'deleteOffer':
      if (!play) {
        problems.push(`${where}: App Store Connect's API can't delete an offer code; deactivate it instead`);
        break;
      }
      if (!op.before || op.after !== null) problems.push(`${where}: deleteOffer goes from an offer (before) to none (after: null)`);
      else if (op.before.kind === PLAY_ONE_TIME_OFFER_KIND && op.before.state !== 'DRAFT') {
        problems.push(`${where}: PricingKit deletes only draft Play offers; deactivate an ${op.before.state.toLowerCase()} offer instead`);
      }
      break;
  }
  const expected = computeInAppOfferIdempotencyKey(op);
  if (op.idempotencyKey !== expected) problems.push(`${where}: idempotencyKey doesn't match the op (expected "${expected}")`);
  return problems;
}

// ---------------------------------------------------------------------------
// Classification

export type InAppOfferClassification =
  | { kind: 'atTarget'; observed: InAppOfferState | null }
  /** pending: ['activate'] when a Play create already took effect as a DRAFT and only the activation is left */
  | { kind: 'ready'; observed: InAppOfferState | null; offer?: StoreOffer; pending?: string[] }
  | { kind: 'drifted'; observed: InAppOfferState | null; message: string };

const NOTHING_SENT = 'Nothing was sent. Re-plan from the current offers.';

function productIdOf(product: ProductRef): string | undefined {
  if (product.type !== 'inapp') return undefined;
  return product.platform === 'apple' ? product.id : product.productId;
}

/** The product's offers of this kind with this key (normally one) */
function findInAppOffer(op: InAppOfferOp, offers: StoreOffer[]): StoreOffer[] {
  const productId = productIdOf(op.target.product);
  return offers.filter((o) => o.kind === op.target.offer.kind && o.key === op.target.offer.key && (!o.inApp || !productId || o.inApp.productId === productId));
}

/** Compare an in-app offer op with the product's offers as read now */
export function classifyInAppOfferOp(op: InAppOfferOp, offers: StoreOffer[]): InAppOfferClassification {
  const label = `${inAppOfferKindLabel(op.target.offer.kind)} "${op.target.offer.key}"`;
  const matches = findInAppOffer(op, offers);
  if (matches.length > 1) return { kind: 'drifted', observed: null, message: `${matches.length} offers have the key "${op.target.offer.key}". ${NOTHING_SENT}` };
  const offer = matches[0];
  const observed = offer?.inApp?.offer ?? null;
  if (offer) {
    const unreadable = [...(offer.problems ?? []), ...Object.entries(offer.territoryProblems ?? {}).map(([t, p]) => `${t}: ${p}`)];
    if (unreadable.length > 0 || !observed) {
      return { kind: 'drifted', observed, message: `The ${label} can't be read unambiguously (${listOf(unreadable, 3) || 'no offer details'}). ${NOTHING_SENT}` };
    }
  }

  switch (op.kind) {
    case 'createOffer': {
      const after = op.after!;
      if (!observed) return { kind: 'ready', observed: null };
      if (!sameInAppOfferContent(observed, after)) return { kind: 'drifted', observed, message: `A ${label} already exists with other prices, eligibility, tags or times. ${NOTHING_SENT}` };
      if (sameLifecycle(observed, after)) return { kind: 'atTarget', observed };
      // A Play create that took effect, but whose activation didn't (yet)
      if (observed.kind === PLAY_ONE_TIME_OFFER_KIND && after.kind === PLAY_ONE_TIME_OFFER_KIND && observed.state === 'DRAFT' && after.state === 'ACTIVE') {
        return { kind: 'ready', observed, offer, pending: ['activate'] };
      }
      return { kind: 'drifted', observed, message: `The ${label} exists but is ${describeLifecycle(observed)}; the plan creates it ${describeLifecycle(after)}. ${NOTHING_SENT}` };
    }
    case 'deleteOffer':
      if (!observed) return { kind: 'atTarget', observed: null };
      if (inAppOfferStateMatches(observed, op.before!)) return { kind: 'ready', observed, offer };
      return { kind: 'drifted', observed, message: `The ${label} changed since the plan was made (it is ${describeLifecycle(observed)}). ${NOTHING_SENT}` };
    default: {
      // Apple's API can't delete an offer code, so a missing one was never created (e.g. undo of a create that
      // failed having created nothing): no code can be redeemed, which is what a deactivation leaves
      if (!observed && op.kind === 'deactivateOffer' && op.target.offer.kind === APPLE_IAP_OFFER_CODE_KIND) return { kind: 'atTarget', observed: null };
      if (!observed) return { kind: 'drifted', observed: null, message: `The ${label} no longer exists. ${NOTHING_SENT}` };
      if (inAppOfferStateMatches(observed, op.after!)) return { kind: 'atTarget', observed };
      if (inAppOfferStateMatches(observed, op.before!)) return { kind: 'ready', observed, offer };
      return { kind: 'drifted', observed, message: `The ${label} changed since the plan was made. ${NOTHING_SENT}` };
    }
  }
}

function describeLifecycle(state: InAppOfferState): string {
  return state.kind === PLAY_ONE_TIME_OFFER_KIND ? state.state : state.active ? 'active' : 'inactive';
}

// ---------------------------------------------------------------------------
// Undo

export interface InAppOfferInverse {
  op?: Omit<InAppOfferOp, 'id'>;
  caveat?: string;
  notReversible?: string;
}

function makeInverse(op: InAppOfferOp, kind: InAppOfferOpKind, before: InAppOfferState | null, after: InAppOfferState | null): Omit<InAppOfferOp, 'id'> {
  const inverse: Omit<InAppOfferOp, 'id' | 'idempotencyKey'> = {
    kind,
    platform: op.platform,
    target: op.target,
    before,
    after,
    ...(op.regionsVersion && (kind === 'createOffer' || kind === 'updateOffer') ? { regionsVersion: op.regionsVersion } : {}),
    note: `undo of ${op.id}`,
  };
  return { ...inverse, idempotencyKey: computeInAppOfferIdempotencyKey(inverse) };
}

/** Regions whose amount off is in another currency after than before */
function currencyMovedRegions(before: PlayOneTimeOfferState, after: PlayOneTimeOfferState, recorded: unknown): string[] {
  const out = new Set<string>();
  for (const [region, config] of Object.entries(after.regions)) {
    const was = before.regions[region]?.price;
    if (was?.type === 'absoluteDiscount' && config.price.type === 'absoluteDiscount' && was.currency !== config.price.currency) out.add(region);
  }
  // Regions the apply found in a currency Play no longer bills them in (run log `oldCurrencyRegions`)
  if (Array.isArray(recorded)) {
    for (const region of recorded) {
      if (typeof region === 'string' && before.regions[region]?.price.type === 'absoluteDiscount' && after.regions[region]) out.add(region);
    }
  }
  return [...out].sort();
}

/** The op that restores what an in-app offer op changed, and what it can't restore */
export function invertInAppOfferOp(op: InAppOfferOp, history: { failed?: boolean; response?: Record<string, unknown> } = {}): InAppOfferInverse {
  const after = op.after;
  const before = op.before;
  if (op.target.offer.kind === APPLE_IAP_OFFER_CODE_KIND) {
    switch (op.kind) {
      case 'createOffer':
        return {
          op: makeInverse(op, 'deactivateOffer', after, { ...(after as AppleIapOfferCodeState), active: false }),
          caveat: "Apple's API can't delete an offer code, so undo deactivates it. Codes customers already redeemed keep their offer.",
        };
      case 'activateOffer':
        return { op: makeInverse(op, 'deactivateOffer', after, before) };
      case 'deactivateOffer':
        return { op: makeInverse(op, 'activateOffer', after, before) };
      default:
        return { notReversible: `${op.kind} isn't an App Store offer code op` };
    }
  }

  switch (op.kind) {
    case 'createOffer': {
      const created = after as PlayOneTimeOfferState;
      const deleteDraft = (caveat: string): InAppOfferInverse => ({ op: makeInverse(op, 'deleteOffer', { ...created, state: 'DRAFT' }, null), caveat });
      const deactivate = (): InAppOfferInverse => ({
        op: makeInverse(op, 'deactivateOffer', created, { ...created, state: 'INACTIVE' }),
        caveat: "PricingKit deletes only draft Play offers, so undo deactivates the offer instead: customers can't take it any more, and its offer ID stays taken.",
      });
      if (created.state === 'DRAFT') return deleteDraft('Deleting the draft offer is irreversible and needs force.');
      if (history.failed) {
        const r = history.response ?? {};
        if (r.activationSent !== true) {
          if (r.createSent !== true && r.created !== true) {
            return { notReversible: "The run log doesn't say how far this create got. If the offer exists in Play Console, deactivate it when active or delete it when it is a draft." };
          }
          return deleteDraft(
            "The create failed before any activation was sent, so the offer is at most a draft: undo deletes that draft (irreversible, needs force). If the create didn't take effect, the undo op finds nothing and is skipped."
          );
        }
        if (r.activated === false) return deleteDraft('The run created the offer but Play refused to activate it; undo deletes the draft (irreversible, needs force).');
        if (r.activated === true) return deactivate();
        return {
          notReversible: 'The activation got no answer, so the offer may be ACTIVE or still a draft. Check it (pricingkit offers or Play Console): deactivate it if it is active, delete it if it is a draft.',
        };
      }
      return deactivate();
    }
    case 'updateOffer': {
      const x = before as PlayOneTimeOfferState;
      const y = after as PlayOneTimeOfferState;
      const moved = currencyMovedRegions(x, y, history.response?.oldCurrencyRegions);
      const target: PlayOneTimeOfferState = moved.length ? { ...x, regions: { ...x.regions, ...Object.fromEntries(moved.map((r) => [r, y.regions[r]])) } } : x;
      const movedNote = moved.length
        ? `${moved.join(', ')} ${moved.length > 1 ? 'keep their' : 'keeps its'} new amount off: Google Play bills ${moved.length > 1 ? 'them' : 'it'} in a new currency now and refuses the old-currency amount.`
        : undefined;
      if (sameInAppOfferContent(target, y)) return { notReversible: `${movedNote ?? ''} Nothing else to undo.`.trim() };
      const added = Object.keys(y.regions).filter((r) => !x.regions[r]);
      const caveats = [...(added.length ? [`Undo removes the regions the update added (${added.join(', ')}).`] : []), ...(movedNote ? [movedNote] : [])];
      return { op: makeInverse(op, 'updateOffer', y, target), ...(caveats.length ? { caveat: caveats.join(' ') } : {}) };
    }
    case 'activateOffer': {
      const x = before as PlayOneTimeOfferState;
      const y = after as PlayOneTimeOfferState;
      if (x.state === 'DRAFT') {
        return {
          op: makeInverse(op, 'deactivateOffer', y, { ...y, state: 'INACTIVE' }),
          caveat: "An activated offer can't return to draft; undo deactivates it (INACTIVE), and PricingKit no longer deletes it.",
        };
      }
      return { op: makeInverse(op, 'deactivateOffer', y, x) };
    }
    case 'deactivateOffer':
      return { op: makeInverse(op, 'activateOffer', after, before) };
    case 'deleteOffer':
      if (!op.regionsVersion) return { notReversible: 'The delete op carries no regionsVersion, so the offer would have to be re-created by hand.' };
      return {
        op: makeInverse(op, 'createOffer', null, before),
        caveat: 'Undo re-creates the draft offer under the same offer ID. Whether Play accepts a deleted offer ID again is not confirmed.',
      };
  }
}

/** The Play one-time product offer ops of a plan that set, change or clear a start / end time, with those changes */
export function inAppOfferTimeChanges(changeSet: { ops: readonly unknown[] }): Array<{ op: InAppOfferOp; timeChanges: string[] }> {
  return changeSet.ops.flatMap((o) => {
    const op = o as InAppOfferOp;
    if ((op as { target?: { offer?: { kind?: string } } }).target?.offer?.kind !== PLAY_ONE_TIME_OFFER_KIND || !op.after) return [];
    const timeChanges = playOfferWindowChanges((op.before as PlayOneTimeOfferState | null) ?? null, op.after as PlayOneTimeOfferState);
    return timeChanges.length ? [{ op, timeChanges }] : [];
  });
}
