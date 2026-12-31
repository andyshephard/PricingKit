// The App Store's own conversion out of US dollars for one subscription or
// in-app purchase (read-only): the equalizations of its USA price point
// nearest USD 100, as exchange rates for a strategy currency the live rates
// lack (PRI-197; in-app purchases PRI-213).

import { ratesFromEqualizedProceeds, type StoreExchangeRates } from '../pricing/store-rates';
import { taxFactorsFromEqualizedPrices } from '../pricing/local-tax';
import {
  getInAppPurchasePricePointEqualizations,
  getSubscriptionPricePointEqualizations,
  listInAppPurchasePricePointsForTerritory,
  listSubscriptionPricePointsByTerritory,
  type TerritoryPricePoint,
} from './price-points';
import { alpha3ToAlpha2 } from './territories';
import type { AppleConnection } from './types';
import type { RequestContext } from '../utils/request-budget';

/** The USA price point the rates are read from: near USD 100, so Apple's rounded price points barely move them */
export const APPLE_RATE_ANCHOR_USD = 100;

/** The USA point nearest APPLE_RATE_ANCHOR_USD with a positive price and proceeds */
function rateAnchor(ladder: readonly TerritoryPricePoint[]): TerritoryPricePoint | undefined {
  let anchor: TerritoryPricePoint | undefined;
  for (const point of ladder) {
    const price = Number(point.customerPrice);
    if (!Number.isFinite(price) || price <= 0 || !(Number(point.proceeds) > 0)) continue;
    if (!anchor || Math.abs(price - APPLE_RATE_ANCHOR_USD) < Math.abs(Number(anchor.customerPrice) - APPLE_RATE_ANCHOR_USD)) anchor = point;
  }
  return anchor;
}

function ratesFromAnchor(anchor: TerritoryPricePoint, equalized: readonly TerritoryPricePoint[]): StoreExchangeRates {
  const points = [
    { territory: 'US', currency: 'USD', customerPrice: anchor.customerPrice, proceeds: anchor.proceeds },
    ...equalized.flatMap((p) => {
      const territory = alpha3ToAlpha2(p.territory);
      return territory && territory !== 'US' ? [{ territory, currency: p.currency, customerPrice: p.customerPrice, proceeds: p.proceeds }] : [];
    }),
  ];
  // The same figures give the local tax factors (PRI-265): customer price over proceeds, US-relative
  const taxFactors = taxFactorsFromEqualizedPrices(points);
  return { store: 'app-store', regions: ratesFromEqualizedProceeds(points), ...(Object.keys(taxFactors).length > 0 ? { taxFactors } : {}) };
}

/** Rates keyed by alpha-2 territory; no USA ladder -> no rates. Two reads (the USA ladder, one equalizations list). */
export async function subscriptionStoreRates(connection: AppleConnection, subscriptionId: string, ctx: RequestContext = {}): Promise<StoreExchangeRates> {
  const anchor = rateAnchor((await listSubscriptionPricePointsByTerritory(connection, subscriptionId, ['USA'], ctx)).get('USA') ?? []);
  if (!anchor) return { store: 'app-store', regions: {} };
  return ratesFromAnchor(anchor, await getSubscriptionPricePointEqualizations(connection, anchor.id, {}, ctx));
}

/**
 * The same for an in-app purchase (its internal App Store Connect ID): the
 * equalizations of its USA price point nearest USD 100. Two reads; no USA
 * ladder -> no rates.
 */
export async function inAppPurchaseStoreRates(connection: AppleConnection, inAppPurchaseId: string, ctx: RequestContext = {}): Promise<StoreExchangeRates> {
  const anchor = rateAnchor(await listInAppPurchasePricePointsForTerritory(connection, inAppPurchaseId, 'USA', ctx));
  if (!anchor) return { store: 'app-store', regions: {} };
  return ratesFromAnchor(anchor, await getInAppPurchasePricePointEqualizations(connection, anchor.id, ctx));
}
