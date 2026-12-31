/**
 * The bulk pricing modals' opt-in local-tax adjustment (PRI-265): the
 * checkbox's effect on the strategy's rate options, and the wording the
 * preview and review show per region. Pure; the factors come from reads the
 * modals already make (Play's region currencies, Apple's store rates).
 */

import { formatMoney, type Money } from '@/lib/google-play/types';
import { alpha3ToAlpha2 } from '@/lib/apple-connect/territories';
import { localTaxFactors, localTaxForBase, LOCAL_TAX_SOURCE_LABEL, type ExchangeRateOptions, type LocalTaxSource } from '@/lib/pricing';

export interface LocalTaxState {
  rateOptions: ExchangeRateOptions;
  /** The base territory has no figure (or none were read): every region is priced without the adjustment */
  baseWarning?: string;
  /** The figures are still being read: the review waits */
  pending: boolean;
}

/**
 * Adds the store's tax factors to the strategy's rate options when the box is
 * ticked. `read` is the store read carrying `taxFactors` (undefined while it
 * loads or when it failed: `loading` tells them apart).
 */
export function withLocalTax(
  rateOptions: ExchangeRateOptions,
  options: { include: boolean; read: { store: LocalTaxSource; taxFactors?: Record<string, number> } | undefined; store: LocalTaxSource; baseRegion: string; loading: boolean }
): LocalTaxState {
  if (!options.include) return { rateOptions, pending: false };
  if (!options.read && options.loading) return { rateOptions, pending: true };
  // App Store dialogs name territories in alpha-3; the factors are keyed alpha-2
  const alpha2 = options.baseRegion.length === 3 ? alpha3ToAlpha2(options.baseRegion) : undefined;
  const base = localTaxForBase(localTaxFactors(options.read), options.store, alpha2 ? [options.baseRegion, alpha2] : [options.baseRegion]);
  return {
    rateOptions: base.localTax ? { ...rateOptions, localTax: base.localTax } : rateOptions,
    ...(base.warning ? { baseWarning: base.warning } : {}),
    pending: false,
  };
}

/** "Local tax x1.2000 (Google Play's tax figures); GBP 23.99 without it", for a region the adjustment changed */
export function localTaxDetail(price: { localTaxFactor?: number; localTaxSource?: LocalTaxSource; priceWithoutLocalTax?: Money; error?: unknown } | undefined): string | undefined {
  if (!price || price.error || price.localTaxFactor === undefined || !price.localTaxSource || !price.priceWithoutLocalTax) return undefined;
  return `Local tax ×${price.localTaxFactor.toFixed(4)} (${LOCAL_TAX_SOURCE_LABEL[price.localTaxSource]}); ${formatMoney(price.priceWithoutLocalTax)} without it`;
}
