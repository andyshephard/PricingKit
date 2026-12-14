// The App Store's own conversion out of US dollars for one subscription
// (read-only): the equalizations of its USA price point nearest USD 100, as
// exchange rates for a strategy currency the live rates lack (PRI-197).

import { ratesFromEqualizedProceeds, type StoreExchangeRates } from '../pricing/store-rates';
import { getSubscriptionPricePointEqualizations, listSubscriptionPricePointsByTerritory } from './price-points';
import { alpha3ToAlpha2 } from './territories';
import type { AppleConnection } from './types';
import type { RequestContext } from '../utils/request-budget';

/** The USA price point the rates are read from: near USD 100, so Apple's rounded price points barely move them */
export const APPLE_RATE_ANCHOR_USD = 100;

/** Rates keyed by alpha-2 territory; no USA ladder -> no rates. Two reads (the USA ladder, one equalizations list). */
export async function subscriptionStoreRates(connection: AppleConnection, subscriptionId: string, ctx: RequestContext = {}): Promise<StoreExchangeRates> {
  const ladder = (await listSubscriptionPricePointsByTerritory(connection, subscriptionId, ['USA'], ctx)).get('USA') ?? [];
  let anchor: (typeof ladder)[number] | undefined;
  for (const point of ladder) {
    const price = Number(point.customerPrice);
    if (!Number.isFinite(price) || price <= 0 || !(Number(point.proceeds) > 0)) continue;
    if (!anchor || Math.abs(price - APPLE_RATE_ANCHOR_USD) < Math.abs(Number(anchor.customerPrice) - APPLE_RATE_ANCHOR_USD)) anchor = point;
  }
  if (!anchor) return { store: 'app-store', regions: {} };
  const equalized = await getSubscriptionPricePointEqualizations(connection, anchor.id, {}, ctx);
  const points = [
    { territory: 'US', currency: 'USD', proceeds: anchor.proceeds },
    ...equalized.flatMap((p) => {
      const territory = alpha3ToAlpha2(p.territory);
      return territory && territory !== 'US' ? [{ territory, currency: p.currency, proceeds: p.proceeds }] : [];
    }),
  ];
  return { store: 'app-store', regions: ratesFromEqualizedProceeds(points) };
}
