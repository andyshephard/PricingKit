// App Store Connect in-app purchase offer codes: read, create, activate and
// deactivate. Endpoints and bodies follow App Store Connect API 4.6.1
// (OpenAPI spec), checked against
// src/lib/apple-connect/__tests__/fixtures/iap-offer-code-requests.schema.json:
//   GET   /v2/inAppPurchases/{id}/offerCodes     (the in-app purchase's own list)
//   GET   /v1/inAppPurchaseOfferCodes/{id}/prices  include=territory,pricePoint
//   POST  /v1/inAppPurchaseOfferCodes            InAppPurchaseOfferCodeCreateRequest (inline prices)
//   PATCH /v1/inAppPurchaseOfferCodes/{id}       InAppPurchaseOfferCodeUpdateRequest (active only)
// There is no DELETE and no price change after create.
//
// Board decision (PRI-253, 2026-12-30): PricingKit handles the offer code and
// its prices only. It never creates custom or one-time-use code batches and
// never reads or handles redeemable code values (the oneTimeUseCodes /
// customCodes relationships are never included or followed).
//
// Reading is strict, like the subscription offer readers: territory, price
// point and currency come only from relationships and included resources;
// anything missing is a territoryProblems / problems entry, never filled in.
// An offer with problems is never written (classify -> drifted).
//
// Not yet confirmed against a real account (see CLAUDE.md Testing): that the
// local inline price IDs (`${price-<alpha3>}`) work for in-app purchase offer
// code creates as they do for promotional offers, which territories Apple
// requires on create, and whether a deactivated code can be activated again.

import {
  APPLE_IAP_OFFER_CODE_ELIGIBILITIES,
  APPLE_IAP_OFFER_CODE_KIND,
  isDecimalString,
  mapWithConcurrency,
  normalizeDecimal,
  type AppleIapOfferCodeEligibility,
  type AppleIapOfferCodeState,
  type OfferTerritoryPrice,
  type StoreOffer,
} from '@/lib/pricing';
import { appleApiRequest } from './client';
import { appleListAll } from './pagination';
import { alpha3ToAlpha2 } from './territories';
import { toAppleTerritoryId } from './subscriptions';
import { APPLE_OFFER_PAGE_LIMIT, OFFER_PRICE_READ_CONCURRENCY } from './offers';
import type { AppleConnection } from './types';
import type { RequestContext } from '../utils/request-budget';
import { toApiError } from '../utils/api-error';

interface Relationship {
  data?: { id: string; type?: string } | null;
}

interface OfferCodeData {
  id: string;
  type?: string;
  attributes?: Record<string, unknown>;
}

interface OfferPriceData {
  id: string;
  relationships?: { territory?: Relationship; pricePoint?: Relationship };
}

interface IncludedItem {
  id: string;
  type: string;
  attributes?: Record<string, unknown>;
}

const OFFER_CODE_FIELDS = 'name,customerEligibilities,productionCodeCount,sandboxCodeCount,active';
const KNOWN_ATTRIBUTES = new Set(['name', 'customerEligibilities', 'productionCodeCount', 'sandboxCodeCount', 'active']);

function sortedEligibilities(value: unknown, problems: string[]): AppleIapOfferCodeEligibility[] {
  if (!Array.isArray(value) || value.length === 0) {
    problems.push('no customerEligibilities');
    return [];
  }
  const known = new Set<AppleIapOfferCodeEligibility>();
  for (const item of value) {
    if (typeof item === 'string' && (APPLE_IAP_OFFER_CODE_ELIGIBILITIES as readonly string[]).includes(item)) known.add(item as AppleIapOfferCodeEligibility);
    else problems.push(`unknown customer eligibility ${JSON.stringify(item)}`);
  }
  return [...known].sort();
}

/** The offer code itself, prices still to read */
function offerCodeFrom(item: OfferCodeData, productId: string): StoreOffer {
  const a = item.attributes ?? {};
  const problems: string[] = [];
  const name = typeof a.name === 'string' && a.name ? a.name : '';
  if (!name) problems.push('no name');
  const extra = Object.keys(a).filter((k) => !KNOWN_ATTRIBUTES.has(k));
  if (extra.length) problems.push(`unknown attribute ${extra.join(', ')} (PricingKit won't write an offer it can't fully read)`);
  const eligibilities = sortedEligibilities(a.customerEligibilities, problems);
  if (typeof a.active !== 'boolean') problems.push('no active flag');
  const active = a.active === true;

  const status: Record<string, string | number | boolean | null> = {};
  for (const field of ['active', 'productionCodeCount', 'sandboxCodeCount'] as const) {
    const v = a[field];
    if (typeof v === 'boolean' || typeof v === 'number') status[field] = v;
  }

  const offer: AppleIapOfferCodeState = { kind: APPLE_IAP_OFFER_CODE_KIND, key: name || item.id, eligibilities, active, prices: {} };
  return {
    kind: APPLE_IAP_OFFER_CODE_KIND,
    storeId: item.id,
    key: name || item.id,
    ...(name ? { name } : {}),
    mode: null,
    duration: null,
    ...(Object.keys(status).length ? { status } : {}),
    prices: {},
    ...(problems.length ? { problems } : {}),
    inApp: { productId, offer },
  };
}

function lookups(included: unknown[]) {
  const points = new Map<string, { customerPrice: unknown; proceeds: unknown }>();
  const currencies = new Map<string, string>();
  for (const item of included as IncludedItem[]) {
    if (item.type === 'inAppPurchasePricePoints' && item.attributes) {
      points.set(item.id, { customerPrice: item.attributes.customerPrice, proceeds: item.attributes.proceeds });
    } else if (item.type === 'territories' && typeof item.attributes?.currency === 'string') {
      currencies.set(item.id, item.attributes.currency);
    }
  }
  return { points, currencies };
}

type PriceRead = { territory: string; price: OfferTerritoryPrice } | { territory: string; problem: string } | { problem: string };

function readPrice(entry: OfferPriceData, refs: ReturnType<typeof lookups>): PriceRead {
  const alpha3 = entry.relationships?.territory?.data?.id;
  if (!alpha3) return { problem: `price ${entry.id} has no territory` };
  const territory = alpha3ToAlpha2(alpha3);
  if (!territory) return { problem: `price ${entry.id} names unknown territory ${alpha3}` };
  const pointId = entry.relationships?.pricePoint?.data?.id;
  if (!pointId) return { territory, problem: `price ${entry.id} in ${territory} has no price point` };
  const point = refs.points.get(pointId);
  if (!point) return { territory, problem: `price ${entry.id} in ${territory}: price point ${pointId} was not returned` };
  if (!isDecimalString(point.customerPrice)) return { territory, problem: `price ${entry.id} in ${territory}: unreadable customer price` };
  const currency = refs.currencies.get(alpha3);
  if (!currency) return { territory, problem: `price ${entry.id} in ${territory} has no currency` };
  return {
    territory,
    price: {
      currency,
      amount: normalizeDecimal(point.customerPrice),
      pricePointId: pointId,
      ...(isDecimalString(point.proceeds) ? { proceeds: normalizeDecimal(point.proceeds) } : {}),
    },
  };
}

/** Read an offer code's prices onto it. Two entries for one territory make that territory a problem. */
async function readPrices(connection: AppleConnection, offer: StoreOffer, ctx: RequestContext): Promise<void> {
  const page = await appleListAll<OfferPriceData>(connection, `/inAppPurchaseOfferCodes/${encodeURIComponent(offer.storeId)}/prices`, {
    queryParams: {
      include: 'territory,pricePoint',
      'fields[inAppPurchaseOfferPrices]': 'territory,pricePoint',
      'fields[inAppPurchasePricePoints]': 'customerPrice,proceeds',
      'fields[territories]': 'currency',
      limit: String(APPLE_OFFER_PAGE_LIMIT),
    },
    budget: ctx.budget,
  });
  const refs = lookups(page.included);
  const seen = new Map<string, number>();
  const ids: Record<string, string> = {};
  for (const entry of page.data) {
    const read = readPrice(entry, refs);
    if (!('territory' in read)) {
      (offer.problems ??= []).push(read.problem);
      continue;
    }
    const count = (seen.get(read.territory) ?? 0) + 1;
    seen.set(read.territory, count);
    if (count > 1) {
      delete offer.prices[read.territory];
      delete ids[read.territory];
      (offer.territoryProblems ??= {})[read.territory] = `${count} prices for one territory`;
      continue;
    }
    if ('price' in read) {
      offer.prices[read.territory] = read.price;
      ids[read.territory] = entry.id;
    } else {
      (offer.territoryProblems ??= {})[read.territory] = read.problem;
    }
  }
  if (Object.keys(ids).length) offer.priceRefs = ids;
  const state = offer.inApp!.offer as AppleIapOfferCodeState;
  state.prices = { ...offer.prices };
}

/**
 * Every offer code of one in-app purchase (App Store Connect resource ID),
 * each with its prices. Read through the in-app purchase's own list, so an
 * offer code of another product is never found. `only` narrows to one store
 * ID or name before any price is read.
 */
export async function listInAppPurchaseOfferCodes(
  connection: AppleConnection,
  inAppPurchaseId: string,
  ctx: RequestContext = {},
  options: { only?: string } = {}
): Promise<StoreOffer[]> {
  try {
    const page = await appleListAll<OfferCodeData>(connection, `/inAppPurchases/${encodeURIComponent(inAppPurchaseId)}/offerCodes`, {
      apiVersion: 'v2',
      queryParams: { 'fields[inAppPurchaseOfferCodes]': OFFER_CODE_FIELDS, limit: String(APPLE_OFFER_PAGE_LIMIT) },
      budget: ctx.budget,
    });
    const offers = page.data
      .map((item) => offerCodeFrom(item, inAppPurchaseId))
      .filter((o) => options.only === undefined || o.storeId === options.only || o.key === options.only);
    await mapWithConcurrency(offers, OFFER_PRICE_READ_CONCURRENCY, (offer) => readPrices(connection, offer, ctx));
    return offers;
  } catch (error) {
    throw toApiError(error, 'apple');
  }
}

// ---------------------------------------------------------------------------
// Writes

export interface IapOfferCodeInput {
  /** App Store Connect in-app purchase resource ID */
  inAppPurchaseId: string;
  name: string;
  customerEligibilities: AppleIapOfferCodeEligibility[];
  /** One per territory (alpha-2 or alpha-3), each an in-app purchase price point */
  prices: Array<{ territory: string; pricePointId: string }>;
}

/** Local ID for an inline-created price, unique per territory within one request */
function inlineId(alpha3: string): string {
  return `\${price-${alpha3}}`;
}

export function iapOfferCodeCreateBody(input: IapOfferCodeInput) {
  const seen = new Set<string>();
  const data: Array<{ type: 'inAppPurchaseOfferPrices'; id: string }> = [];
  const included: unknown[] = [];
  for (const price of input.prices) {
    const alpha3 = toAppleTerritoryId(price.territory);
    if (seen.has(alpha3)) throw new RangeError(`Two prices for territory ${alpha3}`);
    if (!price.pricePointId) throw new RangeError(`No price point for territory ${alpha3}`);
    seen.add(alpha3);
    const id = inlineId(alpha3);
    data.push({ type: 'inAppPurchaseOfferPrices', id });
    included.push({
      type: 'inAppPurchaseOfferPrices',
      id,
      relationships: {
        territory: { data: { type: 'territories', id: alpha3 } },
        pricePoint: { data: { type: 'inAppPurchasePricePoints', id: price.pricePointId } },
      },
    });
  }
  return {
    data: {
      type: 'inAppPurchaseOfferCodes',
      attributes: { name: input.name, customerEligibilities: input.customerEligibilities },
      relationships: {
        inAppPurchase: { data: { type: 'inAppPurchases', id: input.inAppPurchaseId } },
        prices: { data },
      },
    },
    included,
  };
}

/** Create an offer code with its prices. A POST: retried only on 429 by appleApiRequest. */
export async function createInAppPurchaseOfferCode(connection: AppleConnection, input: IapOfferCodeInput, ctx: RequestContext = {}): Promise<{ id: string }> {
  const response = await appleApiRequest<{ data?: { id?: string } }>(connection, '/inAppPurchaseOfferCodes', {
    method: 'POST',
    body: iapOfferCodeCreateBody(input),
    budget: ctx.budget,
  });
  const id = response?.data?.id;
  if (!id) throw new Error('App Store Connect created the in-app purchase offer code but returned no ID');
  return { id };
}

export function iapOfferCodeActiveBody(id: string, active: boolean) {
  return { data: { type: 'inAppPurchaseOfferCodes', id, attributes: { active } } };
}

export async function setInAppPurchaseOfferCodeActive(connection: AppleConnection, id: string, active: boolean, ctx: RequestContext = {}): Promise<void> {
  await appleApiRequest(connection, `/inAppPurchaseOfferCodes/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    body: iapOfferCodeActiveBody(id, active),
    budget: ctx.budget,
  });
}
