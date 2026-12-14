// Region billing currency changes, as read from the store's live data.
// An adapter reports each territory's billing currency now in
// `TerritoryPriceState.currency`; a current price stored in another currency
// means the store moved the territory to a new currency (Play: AR ARS -> USD).
// Such a price can't be re-sent as it is: it needs a price in the new
// currency, which a plan proposes and the user confirms. Never invented.

import type { PriceValue, ProductPriceState, TerritoryPriceState } from './model';
import { compareDecimal, decimalFromNumber, divideDecimal, multiplyDecimal, normalizeDecimal, roundDecimal, type Decimal } from './decimal';
import { FALLBACK_EXCHANGE_RATES, FALLBACK_EXCHANGE_RATES_AS_OF } from './indexes/exchange-rates';
import { currencyScale } from './rounding';

export interface CurrencyChange {
  territory: string;
  /** The currency the stored price is in */
  from: string;
  /** The currency the store bills the territory in now */
  to: string;
  /** The stored price (in `from`) */
  current: PriceValue;
}

/** The territory's currency change, if its stored price is in another currency than it is billed in now */
export function territoryCurrencyChange(state: TerritoryPriceState | undefined): CurrencyChange | undefined {
  if (!state?.current || !state.currency || state.current.currency === state.currency) return undefined;
  return { territory: state.territory, from: state.current.currency, to: state.currency, current: state.current };
}

/** Every territory of a product whose billing currency changed, sorted by territory */
export function currencyChanges(state: ProductPriceState): CurrencyChange[] {
  return Object.keys(state.territories)
    .sort()
    .map((territory) => territoryCurrencyChange(state.territories[territory]))
    .filter((change): change is CurrencyChange => change !== undefined);
}

/** "AR: billing now in USD (was ARS 9999)" */
export function describeCurrencyChange(change: CurrencyChange): string {
  return `${change.territory}: billing now in ${change.to} (was ${change.from} ${change.current.amount})`;
}

/**
 * Exchange rates for converting a territory's old-currency price into the
 * currency it is billed in now: units of each currency per US dollar, and
 * where they come from (shown in every warning).
 */
export interface ConversionRates {
  rates: Readonly<Record<string, number | Decimal>>;
  /** e.g. "built-in fallback rates of 2026-02-01", "Open Exchange Rates, 2026-12-14" */
  source: string;
}

/** An amount converted from one currency into another */
export interface CurrencyConversion {
  from: string;
  to: string;
  /** The amount converted, in `from` */
  amount: Decimal;
  /** The amount in `to`, unrounded (8 decimals): round or snap it yourself */
  converted: Decimal;
  /** Units of `to` per 1 `from` (display) */
  rate: Decimal;
  /** Units of `from` per 1 `to` (display), computed from the tables, not by inverting the rounded `rate` */
  inverseRate: Decimal;
  /** Where the rates came from */
  source: string;
}

const RATE_SCALE = 9;
const CONVERTED_SCALE = 8;

function rateDecimal(rate: number | Decimal | undefined): Decimal | undefined {
  if (rate === undefined) return undefined;
  const value = typeof rate === 'number' ? (Number.isFinite(rate) && rate > 0 ? decimalFromNumber(rate, RATE_SCALE) : undefined) : normalizeDecimal(rate);
  return value !== undefined && compareDecimal(value, '0') > 0 ? value : undefined;
}

/**
 * Convert `amount` from `from` into `to` (rates per US dollar: amount x
 * rate[to] / rate[from]), each currency's rate from the first table that has
 * it, as the strategies' rate chain does (PRI-197). `source` names both
 * tables when they differ. Undefined when a currency is in none: never a
 * rate of 1.
 */
export function convertAmount(amount: Decimal, from: string, to: string, sources: ConversionRates[]): CurrencyConversion | undefined {
  const find = (currency: string): { rate: Decimal; source?: string } | undefined => {
    if (currency === 'USD') return { rate: '1' };
    for (const source of sources) {
      const rate = rateDecimal(source.rates[currency]);
      if (rate) return { rate, source: source.source };
    }
    return undefined;
  };
  const fromRate = find(from);
  const toRate = find(to);
  if (!fromRate || !toRate) return undefined;
  const names = [...new Set([fromRate.source, toRate.source].filter((s): s is string => s !== undefined))];
  return {
    from,
    to,
    amount: normalizeDecimal(amount),
    converted: normalizeDecimal(divideDecimal(multiplyDecimal(amount, toRate.rate), fromRate.rate, CONVERTED_SCALE)),
    rate: normalizeDecimal(divideDecimal(toRate.rate, fromRate.rate, CONVERTED_SCALE)),
    inverseRate: normalizeDecimal(divideDecimal(fromRate.rate, toRate.rate, CONVERTED_SCALE)),
    source: names.length > 0 ? names.join('; ') : (sources[0]?.source ?? 'USD'),
  };
}

/** The built-in fallback rates (FALLBACK_EXCHANGE_RATES), for plans made offline */
export const BUILT_IN_CONVERSION_RATES: ConversionRates = {
  rates: FALLBACK_EXCHANGE_RATES,
  source: `built-in fallback rates of ${FALLBACK_EXCHANGE_RATES_AS_OF}`,
};

/**
 * A store's own conversion out of US dollars (Play's `usdRates`, Apple's
 * equalizations) as a rate table by currency: each currency's rate from the
 * first region billed in it (sorted, so it's stable). For plans: after the
 * built-in rates, as the strategies do offline (PRI-197).
 */
export function storeConversionRates(store: { store: 'google-play' | 'app-store'; regions: Readonly<Record<string, { currency: string; unitsPerUsd: number }>> }): ConversionRates {
  const rates: Record<string, number> = {};
  for (const region of Object.keys(store.regions).sort()) {
    const { currency, unitsPerUsd } = store.regions[region];
    if (!(currency in rates) && Number.isFinite(unitsPerUsd) && unitsPerUsd > 0) rates[currency] = unitsPerUsd;
  }
  return { rates, source: store.store === 'google-play' ? "Google Play's own price conversion" : "the App Store's price equalizations" };
}

/** "1 USD = 1456.11 ARS" (whichever way round reads as a number of at least 1) */
export function describeRate(conversion: CurrencyConversion): string {
  if (compareDecimal(conversion.rate, '1') >= 0) return `1 ${conversion.from} = ${trimRate(conversion.rate)} ${conversion.to}`;
  return `1 ${conversion.to} = ${trimRate(conversion.inverseRate)} ${conversion.from}`;
}

function trimRate(rate: Decimal): string {
  // At most 6 decimals for display; the maths keeps the full rate
  return normalizeDecimal(roundDecimal(rate, 6));
}

/** "converted ARS 9999 to USD 6.8669 at 1 USD = 1456.11 ARS (built-in fallback rates of 2026-02-01)" */
export function describeConversion(conversion: CurrencyConversion): string {
  const shown = normalizeDecimal(roundDecimal(conversion.converted, Math.max(currencyScale(conversion.to), 4)));
  return `converted ${conversion.from} ${conversion.amount} to ${conversion.to} ${shown} at ${describeRate(conversion)} (${conversion.source})`;
}
