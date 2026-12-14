// A store's own conversion out of US dollars, as exchange rates for the
// strategies (StoreExchangeRates): used for a currency the exchange rates
// lack (board decision PRI-197: a region is never skipped for its rate).
// Framework-free.

import type { StoreExchangeRates } from './strategies';

export type { StoreExchangeRates };

/**
 * Rates from Apple's equalizations of one price point: each territory's
 * proceeds over the US one's (proceeds leave out VAT and the commission, which
 * the ratio cancels, so the figure is a plain conversion rate). Territories
 * are alpha-2. Without a US dollar point among them there is no anchor: none.
 */
export function ratesFromEqualizedProceeds(
  points: ReadonlyArray<{ territory: string; currency?: string; proceeds?: string }>
): StoreExchangeRates['regions'] {
  const us = points.find((p) => p.territory === 'US' && p.currency === 'USD');
  const anchor = Number(us?.proceeds);
  if (!Number.isFinite(anchor) || anchor <= 0) return {};
  const out: StoreExchangeRates['regions'] = {};
  for (const point of points) {
    const proceeds = Number(point.proceeds);
    if (!point.currency || !/^[A-Z]{3}$/.test(point.currency) || !Number.isFinite(proceeds) || proceeds <= 0) continue;
    out[point.territory] = { currency: point.currency, unitsPerUsd: point.territory === 'US' ? 1 : proceeds / anchor };
  }
  return out;
}
