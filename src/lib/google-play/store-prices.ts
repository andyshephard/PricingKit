// Google Play's own conversion of a product's current base price (PRI-267,
// "Store price" column): convertRegionPrices of the base region's price.
// Read-only (a POST that changes nothing).

import {
  decimalEquals,
  decimalToMoney,
  divideDecimal,
  isDecimalString,
  isZeroDecimal,
  moneyToDecimal,
  multiplyDecimal,
  normalizeDecimal,
  type StorePrice,
  type StorePriceResult,
} from '../pricing';
import { convertRegionPrices, type ConvertRegionPricesResponse } from './pricing';
import type { TokenSource } from '../token-source';
import type { RequestContext } from '../utils/request-budget';

export interface PlayBasePrice {
  /** Play region code, e.g. GB */
  region: string;
  currency: string;
  /** The region's current price, as stored (tax inclusive where Play includes tax) */
  amount: string;
}

/** Play answers in nanos: 9 fraction digits at most */
const NANO_SCALE = 9;

function decimalOf(money: { units?: string; nanos?: number } | undefined): string | undefined {
  if (!money) return undefined;
  try {
    return moneyToDecimal(money.units, money.nanos);
  } catch {
    return undefined;
  }
}

function pricesFrom(response: ConvertRegionPricesResponse): Record<string, StorePrice> {
  const prices: Record<string, StorePrice> = {};
  for (const [key, converted] of Object.entries(response.convertedRegionPrices ?? {})) {
    const region = typeof converted?.regionCode === 'string' && converted.regionCode ? converted.regionCode : key;
    const currency = converted?.price?.currencyCode;
    const price = decimalOf(converted?.price);
    if (!/^[A-Z]{2}$/.test(region) || typeof currency !== 'string' || !/^[A-Z]{3}$/.test(currency) || price === undefined) continue;
    const tax = converted.taxAmount?.currencyCode === currency ? decimalOf(converted.taxAmount) : undefined;
    prices[region] = { currency, price, ...(tax !== undefined ? { tax } : {}) };
  }
  return prices;
}

function convert(tokens: TokenSource, packageName: string, currency: string, amount: string, ctx: RequestContext) {
  return convertRegionPrices(tokens, packageName, { currencyCode: currency, ...decimalToMoney(amount) }, ctx);
}

/**
 * Play takes the price tax exclusive and answers tax inclusive, with its own
 * price patterns. So when the base region's own converted price differs from
 * its stored price, a second conversion is sent with the input scaled by
 * stored / converted (Decimal, to nanos): two requests at most. The figures
 * are from the last conversion sent; the base region is listed as Play
 * converted it (so a remaining difference shows).
 */
export async function playStorePrices(
  tokens: TokenSource,
  packageName: string,
  base: PlayBasePrice,
  ctx: RequestContext = {},
  options: { now?: () => Date } = {}
): Promise<StorePriceResult> {
  const now = options.now?.() ?? new Date();
  if (!isDecimalString(base.amount) || isZeroDecimal(base.amount)) return { storePrices: null, reason: `${base.region} has no price to convert` };
  const amount = normalizeDecimal(base.amount);
  let response = await convert(tokens, packageName, base.currency, amount, ctx);
  let prices = pricesFrom(response);
  const first = prices[base.region];
  if (!first) return { storePrices: null, reason: `Google Play's conversion has no price for ${base.region}` };
  if (first.currency !== base.currency) return { storePrices: null, reason: `Google Play bills ${base.region} in ${first.currency}, not ${base.currency}` };
  if (!decimalEquals(first.price, amount) && !isZeroDecimal(first.price)) {
    const scaled = divideDecimal(multiplyDecimal(amount, amount), first.price, NANO_SCALE, 'half-up');
    if (!isZeroDecimal(scaled)) {
      response = await convert(tokens, packageName, base.currency, scaled, ctx);
      const second = pricesFrom(response);
      if (second[base.region]?.currency === base.currency) prices = second;
    }
  }
  return {
    storePrices: {
      store: 'google-play',
      anchor: { territory: base.region, currency: base.currency, price: amount },
      readAt: now.toISOString(),
      prices,
    },
  };
}
