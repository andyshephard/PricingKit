// Rounding rules for regional prices (charm endings, zero-decimal and CFA
// currencies, tier ladders). Framework-free; part of the pricing core.

import {
  addDecimal,
  compareDecimal,
  decimalFromNumber,
  decimalToNumber,
  divideDecimal,
  multiplyDecimal,
  normalizeDecimal,
  roundDecimal,
  subtractDecimal,
  type Decimal,
  type DecimalRoundingMode,
} from './decimal';

/**
 * nearest-99 / round-up: a .99 ending (nearest, or the next one up).
 * nearest-x9 / round-up-x9: a last minor-unit digit of 9 (4.23 -> 4.19 / 4.29),
 * from GitHub PR #12. Zero-decimal currencies and CFA francs use the same
 * endings in both families.
 */
export type RoundingMode = 'nearest-tier' | 'nearest-99' | 'round-up' | 'nearest-x9' | 'round-up-x9' | 'none';

export interface RoundingTier {
  price: number;
}

export type GetTiersForCurrency = (
  currency: string
) => readonly RoundingTier[] | undefined;

// Currencies with no minor unit on the stores (JPY, KRW, etc.)
const NO_DECIMAL_CURRENCIES = [
  'JPY', 'KRW', 'VND', 'IDR', 'CLP', 'PYG', 'HUF', 'COP',
  'UGX', 'TZS', 'KZT', 'MNT', 'IQD',
  'XOF', 'XAF', // CFA Francs (West/Central African)
];

// CFA Francs require rounding to multiples of 100 (Google Play requirement)
const CFA_FRANCS = ['XOF', 'XAF'];

export function isZeroDecimalCurrency(currencyCode: string): boolean {
  return NO_DECIMAL_CURRENCIES.includes(currencyCode);
}

/**
 * Round a price DOWN to the nearest charm price at or below it, so a
 * "round" operation never raises a price. Decimal currencies end in
 * `ending` (12.00 -> 11.99, 12.99 stays 12.99); no-decimal currencies use
 * the same 9/90 endings as applyRounding (1234 JPY -> 1190) and CFA francs
 * round down to a multiple of 100. If rounding down would reach zero or
 * below, the price is returned unchanged.
 */
export function roundDownToPriceEnding(
  price: number,
  currencyCode: string,
  ending: number = 0.99
): number {
  let result: number;
  if (CFA_FRANCS.includes(currencyCode)) {
    result = Math.floor(price / 100) * 100;
  } else if (isZeroDecimalCurrency(currencyCode)) {
    if (price >= 1000) {
      result = Math.floor((price + 10) / 100) * 100 - 10;
    } else if (price >= 100) {
      result = Math.floor((price + 1) / 10) * 10 - 1;
    } else {
      result = Math.floor(price);
    }
  } else {
    // Work in cents to avoid float drift (12.99 - 0.99 etc.)
    const cents = Math.round(price * 100);
    const endingCents = Math.round(ending * 100) % 100;
    result = (Math.floor((cents - endingCents) / 100) * 100 + endingCents) / 100;
  }
  return result > 0 ? result : price;
}

/** Which x9 ending: the closest (a tie goes up) or the next one at or above the amount */
export type X9Direction = 'nearest' | 'up';

/**
 * `amount` rounded to a price whose last minor-unit digit is 9, in Decimal
 * maths (no floats): nearest (4.23 -> 4.19, 4.26 -> 4.29, a tie goes up) or
 * up (4.23 -> 4.29, 4.29 stays). Judged on the exact amount. The smallest
 * result is 9 minor units (USD 0.09). Currencies without decimals
 * (`currencyScale` 0) get the same endings as nearest-99 / round-up: CFA
 * francs a multiple of 100, others 9 from 100 and 90 from 1000 (1234 JPY ->
 * 1190 / 1290), whole units below 100.
 */
export function roundToX9Ending(amount: Decimal, currencyCode: string, direction: X9Direction): Decimal {
  const mode = direction === 'up' ? 'ceil' : 'half-up';
  // k rounded from (value + offset) / step, then k * step - offset
  const ending = (value: Decimal, offset: string, step: string): Decimal =>
    subtractDecimal(multiplyDecimal(divideDecimal(addDecimal(value, offset), step, 0, mode), step), offset);
  const atLeast = (value: Decimal, min: string): Decimal => (compareDecimal(value, min) < 0 ? min : value);

  const scale = currencyScale(currencyCode);
  if (scale === 0) {
    if (CFA_FRANCS.includes(currencyCode)) return ending(amount, '0', '100');
    if (compareDecimal(amount, '1000') >= 0) return atLeast(ending(amount, '10', '100'), '90');
    if (compareDecimal(amount, '100') >= 0) return atLeast(ending(amount, '1', '10'), '9');
    return roundDecimal(amount, 0, mode);
  }
  const unit = divideDecimal('1', String(10 ** scale), scale);
  const nine = multiplyDecimal(unit, '9');
  const tenUnits = multiplyDecimal(unit, '10');
  // Candidates are 10k + 9 minor units: k from (amount - 9 units) / 10 units
  const result = ending(amount, normalizeDecimal(`-${nine}`), tenUnits);
  return normalizeDecimal(roundDecimal(atLeast(result, nine), scale));
}

// Apply rounding based on mode. `tiers` (optional) is the list of allowed
// price points for the target currency (used by 'nearest-tier' mode when
// the platform exposes a tier ladder, e.g. Apple App Store Connect).
export function applyRounding(
  price: number,
  mode: RoundingMode,
  currencyCode: string,
  tiers?: readonly RoundingTier[]
): number {
  if (mode === 'none') {
    return Math.round(price * 100) / 100;
  }

  if (mode === 'nearest-x9' || mode === 'round-up-x9') {
    // Strategy output is a float: 6 decimals drop its noise (1.5900000000000003)
    // before the exact Decimal rounding
    const amount = decimalFromNumber(price, 6);
    return decimalToNumber(roundToX9Ending(amount, currencyCode, mode === 'round-up-x9' ? 'up' : 'nearest'));
  }

  // Snap to closest provided tier (e.g. Apple). Falls through to nearest-99
  // when no tier list is supplied (e.g. Google).
  if (mode === 'nearest-tier') {
    if (tiers && tiers.length > 0) {
      let closest = tiers[0];
      let minDiff = Math.abs(closest.price - price);
      for (let i = 1; i < tiers.length; i++) {
        const diff = Math.abs(tiers[i].price - price);
        if (diff < minDiff) {
          minDiff = diff;
          closest = tiers[i];
        }
      }
      return closest.price;
    }
    // Fall through: behave as nearest-99 when no tier list available.
  }

  const isNoDecimal = isZeroDecimalCurrency(currencyCode);
  const isCfaFranc = CFA_FRANCS.includes(currencyCode);

  // Round up to next .99 ending (or platform-equivalent for no-decimal currencies).
  if (mode === 'round-up') {
    if (isCfaFranc) {
      return Math.ceil(price / 100) * 100;
    }
    if (isNoDecimal) {
      if (price >= 1000) {
        const next90 = Math.ceil((price + 10) / 100) * 100 - 10;
        return next90 < 90 ? 90 : next90;
      } else if (price >= 100) {
        const next9 = Math.ceil((price + 1) / 10) * 10 - 1;
        return next9 < 9 ? 9 : next9;
      }
      return Math.ceil(price);
    }
    const cents = Math.round(price * 100);
    if (cents % 100 === 99) return cents / 100; // already .99
    const nextWhole = Math.ceil(price);
    const result = nextWhole - 0.01;
    return result < 0.99 ? 0.99 : result;
  }

  // 'nearest-99' (and the fallthrough from 'nearest-tier' with no tiers).
  if (isCfaFranc) {
    // CFA Francs: round to nearest 100 (.99 not applicable)
    return Math.round(price / 100) * 100;
  }
  if (isNoDecimal) {
    if (price >= 1000) {
      const closest90 = Math.round((price + 10) / 100) * 100 - 10;
      return closest90 < 90 ? 90 : closest90;
    } else if (price >= 100) {
      const closest9 = Math.round((price + 1) / 10) * 10 - 1;
      return closest9 < 9 ? 9 : closest9;
    }
    return Math.round(price);
  }

  const nearestWhole = Math.round(price + 0.01);
  const closest99 = nearestWhole - 0.01;
  return closest99 < 0.99 ? 0.99 : closest99;
}

/** Fraction digits the stores accept for a currency (0 for JPY, KRW, CFA francs, ...). */
export function currencyScale(currencyCode: string): number {
  return isZeroDecimalCurrency(currencyCode) ? 0 : 2;
}

/**
 * A typed amount (e.g. a bulk fixed price) as an exact Decimal in a currency,
 * or why it can't be one: more decimals than `currencyScale` allows is refused,
 * never rounded (USD 4.999, JPY 100.5). Reads the number's shortest decimal
 * form, so 4.99 is 4.99 and 4.9999999999 is refused rather than becoming 5.
 */
export function amountInCurrency(value: number, currencyCode: string): { amount: Decimal } | { error: string } {
  if (!Number.isFinite(value) || value < 0) return { error: 'A price must be 0 or more' };
  const scale = currencyScale(currencyCode);
  const text = String(value);
  const decimals = /e/i.test(text) ? Infinity : (text.split('.')[1]?.length ?? 0);
  if (decimals > scale) {
    return {
      error: scale === 0
        ? `${currencyCode} has no decimals: enter a whole amount`
        : `${currencyCode} has ${scale} decimals: enter at most ${scale} decimal places`,
    };
  }
  return { amount: normalizeDecimal(text) };
}

/**
 * An offer target rounded to a price ending before it snaps (PRI-257: the
 * offer pricing's optional `rounding`). "none" returns the amount unchanged:
 * snap only, as before rounding existed, so plans without it are unchanged.
 */
export function roundOfferAmount(amount: Decimal, mode: Exclude<RoundingMode, 'nearest-tier'> | undefined, currencyCode: string): Decimal {
  if (!mode || mode === 'none') return amount;
  if (mode === 'nearest-x9' || mode === 'round-up-x9') return roundToX9Ending(amount, currencyCode, mode === 'round-up-x9' ? 'up' : 'nearest');
  // applyRounding's endings, on Decimal strings: money never goes through a float here
  const up = mode === 'round-up';
  const to: DecimalRoundingMode = up ? 'ceil' : 'half-up';
  const atLeast = (value: Decimal, min: Decimal) => normalizeDecimal(compareDecimal(value, min) < 0 ? min : value);
  /** round((p + shift) / step) * step - shift, the zero-decimal charm endings */
  const ending = (step: Decimal, shift: Decimal) =>
    subtractDecimal(multiplyDecimal(roundDecimal(multiplyDecimal(addDecimal(amount, shift), divideByStep(step)), 0, to), step), shift);
  if (CFA_FRANCS.includes(currencyCode)) return normalizeDecimal(multiplyDecimal(roundDecimal(multiplyDecimal(amount, '0.01'), 0, to), '100'));
  if (isZeroDecimalCurrency(currencyCode)) {
    if (compareDecimal(amount, '1000') >= 0) return atLeast(ending('100', '10'), '90');
    if (compareDecimal(amount, '100') >= 0) return atLeast(ending('10', '1'), '9');
    return normalizeDecimal(roundDecimal(amount, 0, to));
  }
  if (up) {
    const cents = roundDecimal(amount, 2, 'half-up');
    if (cents.endsWith('.99')) return normalizeDecimal(cents); // already .99
    return atLeast(subtractDecimal(roundDecimal(amount, 0, 'ceil'), '0.01'), '0.99');
  }
  return atLeast(subtractDecimal(roundDecimal(addDecimal(amount, '0.01'), 0, 'half-up'), '0.01'), '0.99');
}

/** 1 / step for the power-of-ten steps above (exact) */
const divideByStep = (step: Decimal): Decimal => (step === '100' ? '0.01' : '0.1');
