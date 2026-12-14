// A fixed price converted into another billing currency (bulk "fixed" on
// regions billed in another currency than the amount's). Framework-free.

import { applyRounding, currencyScale } from './rounding';
import { decimalFromNumber, decimalToNumber, isZeroDecimal, type Decimal } from './decimal';

/** How a converted amount is rounded: charm endings (nearest / up) or only to the currency's decimals */
export type FixedConversionRounding = 'nearest-99' | 'round-up' | 'none';
export const FIXED_CONVERSION_ROUNDINGS = ['nearest-99', 'round-up', 'none'] as const satisfies readonly FixedConversionRounding[];

export const CONVERTED_FIXED_PRICE = 'CONVERTED_FIXED_PRICE';
/** A region the store moved to a new billing currency: its old-currency price was converted into the new one before the change applied */
export const CURRENCY_CONVERTED = 'CURRENCY_CONVERTED';
export const MISSING_EXCHANGE_RATE = 'MISSING_EXCHANGE_RATE';

export type FixedConversion =
  | { amount: Decimal; currency: string; rate: number }
  | { error: typeof MISSING_EXCHANGE_RATE; currency: string };

/** Units of `currency` per US dollar; USD is 1 even when the table omits it */
function unitsPerUsd(rates: Readonly<Record<string, number>>, currency: string): number | undefined {
  const rate = rates[currency] ?? (currency === 'USD' ? 1 : undefined);
  return typeof rate === 'number' && Number.isFinite(rate) && rate > 0 ? rate : undefined;
}

/**
 * `amount` in `from` converted into `to` with `rates` (units per USD, Open
 * Exchange Rates' shape), rounded (`rounding`), then to `to`'s decimals (0 for
 * JPY, KRW, ...). Never a 1.0 fallback: a currency without a rate is
 * MISSING_EXCHANGE_RATE. Zero stays zero (a charm ending never makes it 0.99).
 * `rate` is `to` per `from`.
 */
export function convertFixedAmount(
  amount: Decimal,
  from: string,
  to: string,
  rates: Readonly<Record<string, number>>,
  rounding: FixedConversionRounding
): FixedConversion {
  const fromRate = unitsPerUsd(rates, from);
  const toRate = unitsPerUsd(rates, to);
  if (fromRate === undefined || toRate === undefined) return { error: MISSING_EXCHANGE_RATE, currency: fromRate === undefined ? from : to };
  const rate = toRate / fromRate;
  if (isZeroDecimal(amount)) return { amount: '0', currency: to, rate };
  const converted = decimalToNumber(amount) * rate;
  // 'none': only to the currency's decimals (half away from zero, below)
  const rounded = rounding === 'none' ? converted : applyRounding(converted, rounding, to);
  return { amount: decimalFromNumber(rounded, currencyScale(to)), currency: to, rate };
}

/** A rate for display: 6 significant digits, no exponent ("151.234", "0.00661234") */
export function formatRate(rate: number): string {
  if (!Number.isFinite(rate) || rate <= 0) return String(rate);
  const digits = Math.max(0, 6 - Math.floor(Math.log10(rate)) - 1);
  return Number(rate.toFixed(Math.min(digits, 12))).toString();
}
