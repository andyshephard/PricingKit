// Google Play's per-region price ranges.
//
// PricingKit doesn't check them before sending (checked 2026-12-12):
// - the Android Publisher API exposes no minimum or maximum price anywhere
//   (convertRegionPrices, monetization.subscriptions RegionalBasePlanConfig,
//   inappproducts: the only stated bound is "None of these can be zero");
// - the Play Console help page "Supported locations for distribution to Google
//   Play users" (PLAY_PRICE_RANGES_URL) says its tables give "supported
//   currency and price range information", but the table itself
//   (https://play.google.com/supported-locations) is rendered in the browser
//   from a Play Console service, not published as text we can transcribe.
// So a price outside a region's range is caught by Google, and its refusal is
// rewritten here into one message naming the region. Google doesn't document
// that refusal's wording either, so the match is deliberately loose (a 400
// that talks about a price and a minimum / maximum / range) and Google's own
// words are always quoted.

import { ApiError } from '../utils/api-error';
import { explainInvalidCurrency } from './region-currencies';

export const PRICE_OUT_OF_RANGE = 'PRICE_OUT_OF_RANGE';

/** Play Console help: supported locations, currencies and price ranges */
export const PLAY_PRICE_RANGES_URL = 'https://support.google.com/googleplay/android-developer/table/3541286';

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
    `${PRICE_OUT_OF_RANGE}: ${head} The request changed nothing. Google said: "${quote(message)}". PricingKit doesn't check Play's price ranges before sending (Google publishes them only in Play Console help: ${PLAY_PRICE_RANGES_URL}). Change ${region ? `${region}'s` : 'that region\'s'} price and retry.`,
    { status: 422, code: PRICE_OUT_OF_RANGE, platform: 'google', retryable: false, details: { regions: region ? [{ region }] : [] }, cause: error }
  );
}

/** A Play price write's refusal: a billing currency change (REGION_CURRENCY_CHANGED) or a price out of range (PRICE_OUT_OF_RANGE); else unchanged */
export function explainPlayPriceRefusal(error: unknown): unknown {
  const currency = explainInvalidCurrency(error);
  return currency !== error ? currency : explainPriceOutOfRange(error);
}
