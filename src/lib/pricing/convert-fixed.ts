// A fixed price converted into another billing currency (bulk "fixed" on
// regions billed in another currency than the amount's). Framework-free.

import { applyRounding, currencyScale } from './rounding';
import { decimalFromNumber, decimalToNumber, isZeroDecimal, type Decimal } from './decimal';

/** How a converted amount is rounded: charm endings (.99 or x9, nearest / up) or only to the currency's decimals */
export type FixedConversionRounding = 'nearest-99' | 'round-up' | 'nearest-x9' | 'round-up-x9' | 'none';
export const FIXED_CONVERSION_ROUNDINGS = ['nearest-99', 'round-up', 'nearest-x9', 'round-up-x9', 'none'] as const satisfies readonly FixedConversionRounding[];

export const CONVERTED_FIXED_PRICE = 'CONVERTED_FIXED_PRICE';
/** A region the store moved to a new billing currency: its old-currency price was converted into the new one before the change applied */
export const CURRENCY_CONVERTED = 'CURRENCY_CONVERTED';
export const MISSING_EXCHANGE_RATE = 'MISSING_EXCHANGE_RATE';
/** A converted amount that isn't the plain rounding of the conversion (FixedConversionAdjustment) */
export const CONVERTED_PRICE_ADJUSTED = 'CONVERTED_PRICE_ADJUSTED';

/**
 * Why a converted amount isn't the plain rounding of the conversion (PRI-203):
 * SMALLEST_UNIT: a non-zero amount that would round to 0 is the currency's
 * smallest unit instead; BELOW_PRICE_ENDING: the conversion is below the
 * smallest price ending (USD 0.99, JPY 1, XOF 100), so it is rounded up to the
 * currency's decimals instead of jumping to that ending.
 */
export type FixedConversionAdjustment = 'SMALLEST_UNIT' | 'BELOW_PRICE_ENDING';

export type FixedConversion =
  | { amount: Decimal; currency: string; rate: number; adjustment?: FixedConversionAdjustment }
  | { error: typeof MISSING_EXCHANGE_RATE; currency: string };

/** Units of `currency` per US dollar; USD is 1 even when the table omits it */
function unitsPerUsd(rates: Readonly<Record<string, number>>, currency: string): number | undefined {
  const rate = rates[currency] ?? (currency === 'USD' ? 1 : undefined);
  return typeof rate === 'number' && Number.isFinite(rate) && rate > 0 ? rate : undefined;
}

/**
 * The smallest non-zero price ending in `currency` for a charm rounding: USD
 * 0.99 (.99 endings) or 0.09 (x9 endings); JPY 1 and XOF 100 for both
 */
export function smallestPriceEnding(currency: string, rounding: FixedConversionRounding = 'round-up'): Decimal {
  const scale = currencyScale(currency);
  const up = rounding === 'nearest-x9' || rounding === 'round-up-x9' ? 'round-up-x9' : 'round-up';
  return decimalFromNumber(applyRounding(10 ** -scale, up, currency), scale);
}

/** `value` (> 0) rounded up to `scale` decimals; float noise (0.1 x 0.9) is not rounded up */
function ceilToScale(value: number, scale: number): number {
  const factor = 10 ** scale;
  return Math.ceil(Number((value * factor).toPrecision(12))) / factor;
}

/**
 * `amount` in `from` converted into `to` with `rates` (units per USD, Open
 * Exchange Rates' shape), rounded (`rounding`), then to `to`'s decimals (0 for
 * JPY, KRW, ...). Never a 1.0 fallback: a currency without a rate is
 * MISSING_EXCHANGE_RATE. Zero stays zero (a charm ending never makes it 0.99),
 * and a non-zero amount never becomes 0 (board rule, 2026-12-14): at least the
 * currency's smallest unit (`adjustment: 'SMALLEST_UNIT'`). A price ending is
 * used only when the conversion reaches the smallest one; below it the amount
 * is rounded up to the currency's decimals (`adjustment: 'BELOW_PRICE_ENDING'`),
 * so USD 0.10 is EUR 0.09, not EUR 0.99 (with x9 endings the smallest is 0.09). `rate` is `to` per `from`.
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
  const scale = currencyScale(to);
  const smallestUnit = 10 ** -scale;
  const converted = decimalToNumber(amount) * rate;
  const result = (value: number, adjustment?: FixedConversionAdjustment): FixedConversion => {
    const decimal = decimalFromNumber(value, scale);
    if (isZeroDecimal(decimal)) return { amount: decimalFromNumber(smallestUnit, scale), currency: to, rate, adjustment: 'SMALLEST_UNIT' };
    return { amount: decimal, currency: to, rate, ...(adjustment ? { adjustment } : {}) };
  };
  // 'none': only to the currency's decimals (half away from zero, in decimalFromNumber)
  if (rounding === 'none') return result(converted);
  if (converted < decimalToNumber(smallestPriceEnding(to, rounding))) return result(Math.max(ceilToScale(converted, scale), smallestUnit), 'BELOW_PRICE_ENDING');
  return result(applyRounding(converted, rounding, to));
}

/** A rate for display: 6 significant digits, no exponent ("151.234", "0.00661234") */
export function formatRate(rate: number): string {
  if (!Number.isFinite(rate) || rate <= 0) return String(rate);
  const digits = Math.max(0, 6 - Math.floor(Math.log10(rate)) - 1);
  return Number(rate.toFixed(Math.min(digits, 12))).toString();
}
