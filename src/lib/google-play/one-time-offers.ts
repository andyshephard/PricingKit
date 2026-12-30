// Google Play one-time product offers
// (monetization.onetimeproducts.purchaseOptions.offers).
//
// Endpoints and fields follow the Android Publisher v3 discovery document
// (revision 20261216). Paths are under
// /androidpublisher/v3/applications/{packageName}/oneTimeProducts/{productId}/purchaseOptions/{purchaseOptionId}/offers:
//   list         GET   ...offers                      (purchaseOptionId "-" = every purchase option)
//   batchUpdate  POST  ...offers:batchUpdate          (create with allowMissing: true, or update with updateMask)
//   activate     POST  ...offers/{offerId}:activate
//   deactivate   POST  ...offers/{offerId}:deactivate
//   batchDelete  POST  ...offers:batchDelete
// There is no single create, get, patch or delete.
//
// Reading is strict: anything this model can't hold (an unknown field, a
// pre-order or game reward offer, a region priced two ways, a cancelled
// offer) is a problem on the StoreOffer, and an offer with problems is never
// written.

import {
  decimalFromJsonNumber,
  decimalToMoney,
  isRfc3339Timestamp,
  moneyToDecimal,
  MAX_PLAY_REDEMPTION_LIMIT,
  PLAY_ONE_TIME_OFFER_KIND,
  type Decimal,
  type PlayOneTimeOfferField,
  type PlayOneTimeOfferRegion,
  type PlayOneTimeOfferState,
  type PlayOneTimeOfferStatus,
  type PlayOneTimeRegionPrice,
  type StoreOffer,
} from '@/lib/pricing';
import { compareDecimal } from '@/lib/pricing/decimal';
import { googlePlayFetch } from './client';
import type { RequestContext } from '../utils/request-budget';
import type { Money } from './types';
import type { TokenSource } from '../token-source';

export interface OneTimeOfferIdentity {
  packageName: string;
  productId: string;
  purchaseOptionId: string;
}

/** The OneTimeProductOffer resource as Play sends and accepts it */
export interface OneTimeProductOfferResource {
  packageName?: string;
  productId?: string;
  purchaseOptionId?: string;
  offerId?: string;
  state?: string;
  regionsVersion?: unknown;
  offerTags?: unknown[];
  regionalPricingAndAvailabilityConfigs?: unknown[];
  discountedOffer?: unknown;
  preOrderOffer?: unknown;
  gameRewardOffer?: unknown;
}

interface ListOffersResponse {
  oneTimeProductOffers?: OneTimeProductOfferResource[];
  nextPageToken?: string;
}

const OFFER_FIELDS = new Set(['packageName', 'productId', 'purchaseOptionId', 'offerId', 'state', 'regionsVersion', 'offerTags', 'regionalPricingAndAvailabilityConfigs', 'discountedOffer', 'preOrderOffer', 'gameRewardOffer']);
const REGION_PRICE_FIELDS = ['noOverride', 'relativeDiscount', 'absoluteDiscount'] as const;
const STATES = new Set<string>(['DRAFT', 'ACTIVE', 'INACTIVE']);
const AVAILABILITIES = new Set<string>(['AVAILABLE', 'NO_LONGER_AVAILABLE']);
const REGION = /^[A-Z]{2}$/;

function offersPath(packageName: string, productId: string, purchaseOptionId: string): string {
  return `/androidpublisher/v3/applications/${encodeURIComponent(packageName)}/oneTimeProducts/${encodeURIComponent(productId)}/purchaseOptions/${encodeURIComponent(purchaseOptionId)}/offers`;
}

function identityBody(id: OneTimeOfferIdentity, offerId: string): Record<string, string> {
  return { packageName: id.packageName, productId: id.productId, purchaseOptionId: id.purchaseOptionId, offerId };
}

// ---------------------------------------------------------------------------
// Reads

/** Every offer of a one-time product's purchase option ("-" = every option), following nextPageToken. Every page is charged to the budget. */
export async function listOneTimeProductOffers(
  tokens: TokenSource,
  packageName: string,
  productId: string,
  purchaseOptionId = '-',
  ctx: RequestContext = {}
): Promise<OneTimeProductOfferResource[]> {
  const offers: OneTimeProductOfferResource[] = [];
  const seen = new Set<string>();
  let pageToken: string | undefined;
  do {
    const response = await googlePlayFetch<ListOffersResponse>(tokens, offersPath(packageName, productId, purchaseOptionId), {
      budget: ctx.budget,
      query: { pageSize: 100, pageToken },
    });
    offers.push(...(response?.oneTimeProductOffers ?? []));
    pageToken = response?.nextPageToken || undefined;
    if (pageToken && seen.has(pageToken)) throw new Error(`Play returned the same offers page token twice for ${productId}/${purchaseOptionId}`);
    if (pageToken) seen.add(pageToken);
  } while (pageToken);
  return offers;
}

// ---------------------------------------------------------------------------
// Writes

/**
 * Create (allowMissing, the offer starts as DRAFT) or update (updateMask) one
 * offer with offers:batchUpdate. A create is retried on 429 only: after a
 * 5xx, a timeout or a network error the offer may exist, so the client never
 * sends it again (the executor's next read, or a resume, decides). Updates
 * are idempotent and retried as usual.
 */
export async function upsertOneTimeProductOffer(
  tokens: TokenSource,
  id: OneTimeOfferIdentity,
  body: OneTimeProductOfferResource,
  regionsVersion: string,
  options: { create: true } | { create: false; updateMask: PlayOneTimeOfferField[] },
  ctx: RequestContext = {}
): Promise<OneTimeProductOfferResource | undefined> {
  if (!options.create && options.updateMask.length === 0) throw new Error('upsertOneTimeProductOffer needs at least one field in updateMask');
  const request = {
    oneTimeProductOffer: body,
    regionsVersion: { version: regionsVersion },
    ...(options.create ? { allowMissing: true, updateMask: 'regionalPricingAndAvailabilityConfigs,offerTags,discountedOffer' } : { updateMask: options.updateMask.join(',') }),
  };
  const response = await googlePlayFetch<{ oneTimeProductOffers?: OneTimeProductOfferResource[] }>(tokens, `${offersPath(id.packageName, id.productId, id.purchaseOptionId)}:batchUpdate`, {
    method: 'POST',
    budget: ctx.budget,
    retryOnlyRateLimited: options.create,
    body: { requests: [request] },
  });
  return response?.oneTimeProductOffers?.[0];
}

/** POST ...offers/{offerId}:activate or :deactivate. Retried on 429 only. */
export async function setOneTimeProductOfferActive(
  tokens: TokenSource,
  id: OneTimeOfferIdentity,
  offerId: string,
  active: boolean,
  ctx: RequestContext = {}
): Promise<OneTimeProductOfferResource> {
  return googlePlayFetch<OneTimeProductOfferResource>(tokens, `${offersPath(id.packageName, id.productId, id.purchaseOptionId)}/${encodeURIComponent(offerId)}:${active ? 'activate' : 'deactivate'}`, {
    method: 'POST',
    budget: ctx.budget,
    retryOnlyRateLimited: true,
    body: identityBody(id, offerId),
  });
}

/** POST ...offers:batchDelete with one offer (PricingKit deletes draft offers only; irreversible) */
export async function deleteOneTimeProductOffer(tokens: TokenSource, id: OneTimeOfferIdentity, offerId: string, ctx: RequestContext = {}): Promise<void> {
  await googlePlayFetch<void>(tokens, `${offersPath(id.packageName, id.productId, id.purchaseOptionId)}:batchDelete`, {
    method: 'POST',
    budget: ctx.budget,
    body: { requests: [identityBody(id, offerId)] },
  });
}

// ---------------------------------------------------------------------------
// Model -> resource

function money(currency: string, amount: Decimal): Money {
  return { currencyCode: currency, ...decimalToMoney(amount) } as Money;
}

function regionResource(region: string, config: PlayOneTimeOfferRegion): Record<string, unknown> {
  const price = config.price;
  const priced =
    price.type === 'noOverride'
      ? { noOverride: {} }
      : price.type === 'relativeDiscount'
        ? { relativeDiscount: Number(price.fraction) }
        : { absoluteDiscount: money(price.currency, price.amount) };
  return { regionCode: region, availability: config.availability, ...priced };
}

/** The OneTimeProductOffer body for a create or an update: every writable field from the state (state is output only). Regions are sent sorted. */
export function oneTimeOfferResource(id: OneTimeOfferIdentity, state: PlayOneTimeOfferState): OneTimeProductOfferResource {
  return {
    packageName: id.packageName,
    productId: id.productId,
    purchaseOptionId: id.purchaseOptionId,
    offerId: state.key,
    offerTags: state.tags.map((tag) => ({ tag })),
    regionalPricingAndAvailabilityConfigs: Object.keys(state.regions)
      .sort()
      .map((r) => regionResource(r, state.regions[r])),
    discountedOffer: {
      ...(state.startTime ? { startTime: state.startTime } : {}),
      ...(state.endTime ? { endTime: state.endTime } : {}),
      ...(state.redemptionLimit ? { redemptionLimit: String(state.redemptionLimit) } : {}),
    },
  };
}

// ---------------------------------------------------------------------------
// Resource -> model (strict)

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

function unknownKeys(value: Record<string, unknown>, allowed: Set<string> | readonly string[]): string[] {
  const set = allowed instanceof Set ? allowed : new Set(allowed);
  return Object.keys(value).filter((k) => !set.has(k));
}

function readMoney(value: unknown): { currency: string; amount: Decimal } | string {
  if (!isObject(value)) return 'not a Money object';
  const extra = unknownKeys(value, ['currencyCode', 'units', 'nanos']);
  if (extra.length) return `unknown Money field ${extra.join(', ')}`;
  const currency = value.currencyCode;
  if (typeof currency !== 'string' || !/^[A-Z]{3}$/.test(currency)) return 'no currency code';
  if (value.units !== undefined && typeof value.units !== 'string' && typeof value.units !== 'number') return 'units is not a number';
  if (value.nanos !== undefined && typeof value.nanos !== 'number') return 'nanos is not a number';
  try {
    return { currency, amount: moneyToDecimal(value.units === undefined ? undefined : String(value.units), value.nanos as number | undefined) };
  } catch {
    return 'unreadable amount';
  }
}

function readRegionPrice(config: Record<string, unknown>): PlayOneTimeRegionPrice | string {
  const set = REGION_PRICE_FIELDS.filter((f) => config[f] !== undefined);
  if (set.length !== 1) return set.length === 0 ? 'no noOverride, relativeDiscount or absoluteDiscount' : `priced ${set.length} ways (${set.join(', ')})`;
  switch (set[0]) {
    case 'noOverride':
      if (!isObject(config.noOverride) || Object.keys(config.noOverride).length > 0) return 'noOverride is not an empty object';
      return { type: 'noOverride' };
    case 'relativeDiscount': {
      const fraction = decimalFromJsonNumber(config.relativeDiscount);
      if (fraction === undefined) return 'relativeDiscount is not a plain number';
      if (compareDecimal(fraction, '0') <= 0 || compareDecimal(fraction, '1') >= 0) return `relativeDiscount ${fraction} is not between 0 and 1`;
      return { type: 'relativeDiscount', fraction };
    }
    default: {
      const m = readMoney(config.absoluteDiscount);
      if (typeof m === 'string') return `absoluteDiscount: ${m}`;
      if (compareDecimal(m.amount, '0') <= 0) return `absoluteDiscount ${m.amount} is not above 0`;
      return { type: 'absoluteDiscount', currency: m.currency, amount: m.amount };
    }
  }
}

/** redemptionLimit is an int64, sent as a string; unset or 0 = unlimited */
function readRedemptionLimit(value: unknown): number | undefined | string {
  if (value === undefined) return undefined;
  const n = typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : typeof value === 'number' ? value : NaN;
  if (!Number.isInteger(n) || n < 0 || n > MAX_PLAY_REDEMPTION_LIMIT) return `redemptionLimit ${JSON.stringify(value)} is not a whole number from 0 to ${MAX_PLAY_REDEMPTION_LIMIT}`;
  return n === 0 ? undefined : n;
}

/**
 * Read one OneTimeProductOffer into a StoreOffer (kind play.oneTimeOffer).
 * Never throws and never guesses: whatever can't be read becomes a problem
 * (offer-wide) or a territory problem (one region), and `inApp.offer` holds
 * what could be read.
 */
export function parseOneTimeProductOffer(raw: unknown, expected?: { productId: string; purchaseOptionId?: string }): StoreOffer {
  const problems: string[] = [];
  const territoryProblems: Record<string, string> = {};
  const regionProblem = (region: string, message: string) => {
    territoryProblems[region] = territoryProblems[region] ? `${territoryProblems[region]}; ${message}` : message;
  };
  const r: Record<string, unknown> = isObject(raw) ? raw : {};
  if (!isObject(raw)) problems.push('the offer is not an object');

  const extra = unknownKeys(r, OFFER_FIELDS);
  if (extra.length) problems.push(`unknown field ${extra.join(', ')} (PricingKit won't write an offer it can't fully read)`);
  const offerId = typeof r.offerId === 'string' ? r.offerId : '';
  if (!offerId) problems.push('no offerId');
  const productId = typeof r.productId === 'string' ? r.productId : expected?.productId ?? '';
  const purchaseOptionId = typeof r.purchaseOptionId === 'string' ? r.purchaseOptionId : expected?.purchaseOptionId ?? '';
  if (!productId) problems.push('no productId');
  if (!purchaseOptionId) problems.push('no purchaseOptionId');
  if (expected && productId && productId !== expected.productId) problems.push(`belongs to product ${productId}, not ${expected.productId}`);
  if (expected?.purchaseOptionId && purchaseOptionId && purchaseOptionId !== expected.purchaseOptionId) problems.push(`belongs to purchase option ${purchaseOptionId}, not ${expected.purchaseOptionId}`);

  let state: PlayOneTimeOfferStatus = 'DRAFT';
  if (typeof r.state === 'string' && STATES.has(r.state)) state = r.state as PlayOneTimeOfferStatus;
  else problems.push(`state ${JSON.stringify(r.state ?? null)} is not one PricingKit handles (DRAFT, ACTIVE or INACTIVE)`);

  // Offer type: only discounted offers are modelled
  if (r.preOrderOffer !== undefined) problems.push('a pre-order offer, which PricingKit does not support');
  if (r.gameRewardOffer !== undefined) problems.push('a game reward offer, which PricingKit does not support');
  const window: Pick<PlayOneTimeOfferState, 'startTime' | 'endTime' | 'redemptionLimit'> = {};
  if (r.discountedOffer === undefined) {
    if (r.preOrderOffer === undefined && r.gameRewardOffer === undefined) problems.push('no discountedOffer');
  } else if (!isObject(r.discountedOffer)) {
    problems.push('discountedOffer is not an object');
  } else {
    const d = r.discountedOffer;
    const bad = unknownKeys(d, ['startTime', 'endTime', 'redemptionLimit']);
    if (bad.length) problems.push(`discountedOffer: unknown field ${bad.join(', ')}`);
    for (const field of ['startTime', 'endTime'] as const) {
      const value = d[field];
      if (value === undefined) continue;
      if (isRfc3339Timestamp(value)) window[field] = value;
      else problems.push(`discountedOffer.${field} is not an RFC 3339 timestamp`);
    }
    if (window.startTime && window.endTime && Date.parse(window.endTime) <= Date.parse(window.startTime)) problems.push('endTime is not after startTime');
    const limit = readRedemptionLimit(d.redemptionLimit);
    if (typeof limit === 'string') problems.push(limit);
    else if (limit !== undefined) window.redemptionLimit = limit;
  }

  // Regions
  const regions: PlayOneTimeOfferState['regions'] = {};
  if (!Array.isArray(r.regionalPricingAndAvailabilityConfigs) || r.regionalPricingAndAvailabilityConfigs.length === 0) problems.push('no regionalPricingAndAvailabilityConfigs');
  const seen = new Set<string>();
  for (const config of Array.isArray(r.regionalPricingAndAvailabilityConfigs) ? r.regionalPricingAndAvailabilityConfigs : []) {
    if (!isObject(config) || typeof config.regionCode !== 'string' || !REGION.test(config.regionCode)) {
      problems.push('a regional config without a valid regionCode');
      continue;
    }
    const region = config.regionCode;
    if (seen.has(region)) {
      regionProblem(region, 'listed twice');
      delete regions[region];
      continue;
    }
    seen.add(region);
    const bad = unknownKeys(config, ['regionCode', 'availability', ...REGION_PRICE_FIELDS]);
    if (bad.length) {
      regionProblem(region, `unknown field ${bad.join(', ')}`);
      continue;
    }
    if (typeof config.availability !== 'string' || !AVAILABILITIES.has(config.availability)) {
      regionProblem(region, `availability ${JSON.stringify(config.availability ?? null)} is not AVAILABLE or NO_LONGER_AVAILABLE`);
      continue;
    }
    const price = readRegionPrice(config);
    if (typeof price === 'string') regionProblem(region, price);
    else regions[region] = { availability: config.availability as PlayOneTimeOfferRegion['availability'], price };
  }

  // Tags
  const tags: string[] = [];
  if (r.offerTags !== undefined && !Array.isArray(r.offerTags)) problems.push('offerTags is not a list');
  for (const t of Array.isArray(r.offerTags) ? r.offerTags : []) {
    if (!isObject(t) || typeof t.tag !== 'string' || unknownKeys(t, ['tag']).length) problems.push('an offer tag without a tag');
    else if (tags.includes(t.tag)) problems.push(`offer tag ${t.tag} listed twice`);
    else tags.push(t.tag);
  }
  tags.sort();

  const offer: PlayOneTimeOfferState = { kind: PLAY_ONE_TIME_OFFER_KIND, key: offerId, state, ...window, tags, regions };
  const regionsVersion = isObject(r.regionsVersion) && typeof r.regionsVersion.version === 'string' ? r.regionsVersion.version : undefined;
  return {
    kind: PLAY_ONE_TIME_OFFER_KIND,
    storeId: offerId,
    key: offerId,
    mode: null,
    duration: null,
    status: { state, ...(regionsVersion ? { regionsVersion } : {}) },
    prices: {},
    ...(Object.keys(territoryProblems).length ? { territoryProblems } : {}),
    ...(problems.length ? { problems } : {}),
    inApp: { productId, purchaseOptionId, offer },
  };
}
