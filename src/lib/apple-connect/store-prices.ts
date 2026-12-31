// The App Store's own conversion of a product's current base price (PRI-267,
// "Store price" column): Apple's equalizations of the price point the base
// territory is on now. Read-only. Unlike store-rates.ts (USA point nearest
// USD 100, for exchange rates) this anchors at the product's own base price.

import { isDecimalString, normalizeDecimal, type StorePrice, type StorePriceResult, type TerritoryPriceState } from '../pricing';
import {
  getInAppPurchasePricePointEqualizations,
  getSubscriptionPricePointEqualizations,
  listSubscriptionPriceEntries,
  type TerritoryPricePoint,
} from './price-points';
import { getBaseTerritoryForProduct, listInAppPurchasePriceEntries } from './products';
import { inAppPurchaseTerritoryStates } from './iap-price-state';
import { subscriptionTerritoryStates } from './subscription-price-state';
import { alpha3ToAlpha2 } from './territories';
import type { AppleConnection } from './types';
import type { RequestContext } from '../utils/request-budget';

export interface StorePriceOptions {
  /** Defaults to the current time */
  now?: () => Date;
}

export interface InAppStorePriceOptions extends StorePriceOptions {
  /** Base territory (alpha-2) to anchor at; without it, the price schedule's base territory (one more read) */
  territory?: string;
}

/**
 * The base territory's current price as an anchor: refused (with a reason)
 * when the territory has no current price, a problem on it, or no price point.
 */
function anchorOf(state: TerritoryPriceState | undefined, territory: string): { ok: true; pricePointId: string; currency: string; price: string } | { ok: false; reason: string } {
  if (!state) return { ok: false, reason: `${territory} has no price` };
  if (state.problems?.current) return { ok: false, reason: `${territory}: ${state.problems.current}` };
  const current = state.current;
  if (!current || !current.pricePointId) return { ok: false, reason: `${territory} has no current price` };
  return { ok: true, pricePointId: current.pricePointId, currency: current.currency, price: current.amount };
}

/**
 * Equalized points by alpha-2 territory. A point without a known territory,
 * currency or decimal price is left out; a territory Apple lists twice is
 * left out too (never a pick).
 */
function pricesFrom(points: readonly TerritoryPricePoint[]): Record<string, StorePrice> {
  const seen = new Map<string, number>();
  for (const p of points) {
    const t = alpha3ToAlpha2(p.territory);
    if (t) seen.set(t, (seen.get(t) ?? 0) + 1);
  }
  const prices: Record<string, StorePrice> = {};
  for (const p of points) {
    const territory = alpha3ToAlpha2(p.territory);
    if (!territory || seen.get(territory) !== 1) continue;
    if (!p.currency || !/^[A-Z]{3}$/.test(p.currency) || !isDecimalString(p.customerPrice)) continue;
    prices[territory] = { currency: p.currency, price: normalizeDecimal(p.customerPrice), pricePointId: p.id };
  }
  return prices;
}

function table(
  territory: string,
  anchor: { pricePointId: string; currency: string; price: string },
  equalized: readonly TerritoryPricePoint[],
  readAt: Date
): StorePriceResult {
  const prices = pricesFrom(equalized);
  // The base territory itself is on its own point
  prices[territory] = { currency: anchor.currency, price: anchor.price, pricePointId: anchor.pricePointId };
  return {
    storePrices: {
      store: 'app-store',
      anchor: { territory, currency: anchor.currency, price: anchor.price, pricePointId: anchor.pricePointId },
      readAt: readAt.toISOString(),
      prices,
    },
  };
}

/**
 * A subscription's base territory (alpha-2, the caller's per-product base
 * territory: there is no default) -> the equalizations of its current price
 * point. Requests: the price entries (paginated, limit 200) and one
 * equalizations list (limit 8000). Ownership is the caller's check.
 */
export async function subscriptionStorePrices(
  connection: AppleConnection,
  subscriptionId: string,
  baseTerritory: string,
  ctx: RequestContext = {},
  options: StorePriceOptions = {}
): Promise<StorePriceResult> {
  const now = options.now?.() ?? new Date();
  const entries = await listSubscriptionPriceEntries(connection, subscriptionId, ctx);
  const { territories } = subscriptionTerritoryStates(entries, now.toISOString().slice(0, 10));
  const anchor = anchorOf(territories[baseTerritory], baseTerritory);
  if (!anchor.ok) return { storePrices: null, reason: anchor.reason };
  const equalized = await getSubscriptionPricePointEqualizations(connection, anchor.pricePointId, {}, ctx);
  return table(baseTerritory, anchor, equalized, now);
}

/**
 * An in-app purchase (its internal ID, found by the caller in the selected
 * app's own list) -> the equalizations of its schedule base territory's
 * current price point. Requests: the base territory, the strict price
 * entries (manual + automatic, paginated) and one equalizations list.
 */
export async function inAppPurchaseStorePrices(
  connection: AppleConnection,
  inAppPurchaseId: string,
  ctx: RequestContext = {},
  options: InAppStorePriceOptions = {}
): Promise<StorePriceResult> {
  const now = options.now?.() ?? new Date();
  // The caller's base territory when it names one (so its cache key and this
  // anchor are the same territory, PRI-283), else the schedule's own
  const base = options.territory ?? (await getBaseTerritoryForProduct(connection, inAppPurchaseId, ctx));
  const baseTerritory = base ? (base.length === 3 ? alpha3ToAlpha2(base) : base) : null;
  if (!baseTerritory) return { storePrices: null, reason: 'the price schedule has no readable base territory' };
  const { entries } = await listInAppPurchasePriceEntries(connection, inAppPurchaseId, ctx);
  const { territories } = inAppPurchaseTerritoryStates(entries, now.toISOString().slice(0, 10));
  const anchor = anchorOf(territories[baseTerritory], baseTerritory);
  if (!anchor.ok) return { storePrices: null, reason: anchor.reason };
  const equalized = await getInAppPurchasePricePointEqualizations(connection, anchor.pricePointId, ctx);
  return table(baseTerritory, anchor, equalized, now);
}
