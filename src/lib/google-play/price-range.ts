// Google Play's per-region price ranges.
//
// Google publishes them only in Play Console help (the Android Publisher API
// exposes no minimum or maximum anywhere); the table is transcribed into
// lib/pricing/play-price-ranges.ts (dates there and in REFERENCE_DATA).
// - Before sending: the edit routes pass `priceRangeWarnings` to the write
//   helpers, which raise a changed price below Google's published minimum to
//   it (fitChangedPlayPrices, RAISED_TO_STORE_MINIMUM) and note one above the
//   maximum (ABOVE_STORE_MAXIMUM, sent unchanged: an account may have
//   Google's raised limit, which PricingKit can't see). Previews and plans
//   raise the price themselves, so what they show is what is sent.
// - After: Google's own refusal of a price outside a region's range is
//   rewritten here into one message naming the region (PRICE_OUT_OF_RANGE).
//   Google doesn't document that refusal's wording, so the match is
//   deliberately loose (a 400 that talks about a price and a minimum /
//   maximum / range) and Google's own words are always quoted.

import { ApiError } from '../utils/api-error';
import { explainInvalidCurrency } from './region-currencies';
import { fitPlayPriceRange, PLAY_PRICE_RANGES_PUBLISHED, PLAY_PRICE_RANGES_HELP_URL, type PlayPriceRangeWarning } from '../pricing/play-price-ranges';
import type { Money } from './types';

export const PRICE_OUT_OF_RANGE = 'PRICE_OUT_OF_RANGE';

/** Play Console help: supported locations, currencies and price ranges */
export const PLAY_PRICE_RANGES_URL = PLAY_PRICE_RANGES_HELP_URL;

const MAX_QUOTED = 300;
const PRICE = /\bprices?\b/i;
// A range word is required: a comparison alone ("less than", "above",
// "exceeds") is also how Google words other price rules, e.g. "Offer phase
// price must be less than the base plan price.", which aren't about the
// region's range.
const RANGE =
  /\b(?:minimum|maximum|min|max|out of (?:the )?(?:allowed |valid |supported )?range|outside (?:of )?(?:the )?(?:allowed |valid |supported )?range|price range|too (?:low|high|small|large))\b/i;
const REGION = /\b[Rr]egion(?:[ _]?[Cc]ode)?\b\W{0,3}([A-Z]{2})\b/;

function quote(message: string): string {
  const flat = message.replace(/\s+/g, ' ').trim();
  return flat.length > MAX_QUOTED ? `${flat.slice(0, MAX_QUOTED)}...` : flat;
}

/**
 * Google's own refusal of a price outside a region's accepted range (a 400
 * mentioning a price and a minimum, maximum or range) as PRICE_OUT_OF_RANGE
 * (422) naming the region when Google does, with Google's words quoted.
 * Anything else is returned unchanged.
 */
export function explainPriceOutOfRange(error: unknown): unknown {
  if (!(error instanceof ApiError) || error.platform !== 'google' || error.status !== 400) return error;
  const message = error.message;
  if (!PRICE.test(message) || !RANGE.test(message)) return error;
  const region = REGION.exec(message)?.[1];
  const head = region
    ? `Google Play refused the price for ${region} as outside the range it accepts there.`
    : 'Google Play refused a price as outside the range it accepts in one of the regions sent.';
  return new ApiError(
    `${PRICE_OUT_OF_RANGE}: ${head} The request changed nothing. Google said: "${quote(message)}". PricingKit checks prices against Google's published ranges (the version dated ${PLAY_PRICE_RANGES_PUBLISHED}; ${PLAY_PRICE_RANGES_URL}), and sends prices above the listed maximum unchanged; Google's current ranges may differ. Change ${region ? `${region}'s` : 'that region\'s'} price and retry.`,
    { status: 422, code: PRICE_OUT_OF_RANGE, platform: 'google', retryable: false, details: { regions: region ? [{ region }] : [] }, cause: error }
  );
}

/** A Play price write's refusal: a billing currency change (REGION_CURRENCY_CHANGED) or a price out of range (PRICE_OUT_OF_RANGE); else unchanged */
export function explainPlayPriceRefusal(error: unknown): unknown {
  const currency = explainInvalidCurrency(error);
  return currency !== error ? currency : explainPriceOutOfRange(error);
}

const sameMoney = (a: Money | undefined, b: Money) =>
  !!a && a.currencyCode === b.currencyCode && String(a.units ?? '0') === String(b.units ?? '0') && (a.nanos ?? 0) === (b.nanos ?? 0);

/**
 * The prices a write sends, fitted to Google Play's published ranges: each
 * region whose price this write changes is raised to the region's minimum
 * when below it, and a warning is pushed for it (and for one above the
 * maximum, sent unchanged). A price re-sent as fetched is never judged.
 */
export function fitChangedPlayPrices<M extends Money>(prices: Record<string, M>, current: Record<string, Money | undefined>, warnings: PlayPriceRangeWarning[]): Record<string, M> {
  const out: Record<string, M> = {};
  for (const [region, money] of Object.entries(prices)) {
    if (!money?.currencyCode || sameMoney(current[region], money)) {
      out[region] = money;
      continue;
    }
    const fitted = fitPlayPriceRange(region, money);
    out[region] = fitted.price;
    if (fitted.warning) warnings.push(fitted.warning);
  }
  return out;
}
