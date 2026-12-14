// Google Play's per-region price ranges, as published by Google.
//
// SOURCE: "Supported locations for distribution to Google Play users",
// https://play.google.com/supported-locations (en-US), the table Play Console
// help (PLAY_PRICE_RANGES_HELP_URL) points to for "supported currency and price
// range information". The page is rendered in the browser, so it was
// transcribed by hand: Google's page says "The selected version of this page
// was published on September 28, 2026"; transcribed 2026-12-14. Amounts are
// exact as published (thousands separators removed; JOD has 3 decimals).
//
// Facts from the page:
// - "Listed price ranges apply to paid apps, in-app products and
//   subscriptions": one range per region, the same for one-time products and
//   subscription base plans.
// - "Eligible developers can request an increased maximum price limit of USD
//   10,000 (or the equivalent in local currency)" (PLAY_RAISED_MAXIMUM_URL).
//   PricingKit can't see whether an account has it, so a price above the
//   maximum is sent unchanged with a warning; Google's own refusal
//   (PRICE_OUT_OF_RANGE, lib/google-play/price-range.ts) is the backstop.
// - Purchases aren't available in PLAY_NO_PURCHASE_REGIONS, and the "Rest of
//   the world" regions (PLAY_REST_OF_WORLD_REGIONS) can't have individual
//   prices; neither has a range, so neither is in the table.
//
// The check (checkPlayPriceRange; board decision on PRI-184: never skip a
// region because of its range):
// - below the minimum: raised to the minimum before sending, with a warning
//   (RAISED_TO_STORE_MINIMUM), like App Store snapping to its lowest price
//   point;
// - above the maximum: sent unchanged, with a warning (ABOVE_STORE_MAXIMUM);
// - a price in another currency than the table lists (Play moved the region
//   to a new billing currency since), or a region not in the table: not
//   checked, nothing changed, never converted.
// Refresh: re-transcribe the page, update the dates here and the
// `playPriceRanges` entry in REFERENCE_DATA (freshness.ts) follows.
//
// Framework-free: Decimal strings, no network.

import { compareDecimal, decimalToMoney, isDecimalString, moneyToDecimal, normalizeDecimal, type Decimal } from './decimal';

export const PLAY_PRICE_RANGES_SOURCE_URL = 'https://play.google.com/supported-locations';
/** Play Console help: supported locations, currencies and price ranges */
export const PLAY_PRICE_RANGES_HELP_URL = 'https://support.google.com/googleplay/android-developer/table/3541286';
/** Play Console help: requesting the raised maximum (USD 10,000) */
export const PLAY_RAISED_MAXIMUM_URL = 'https://support.google.com/googleplay/android-developer/answer/16247119';
/** The date Google's page gives for the version transcribed */
export const PLAY_PRICE_RANGES_PUBLISHED = '2026-09-28';
/** The date the table was transcribed (REFERENCE_DATA asOf) */
export const PLAY_PRICE_RANGES_TRANSCRIBED = '2026-12-14';

export const RAISED_TO_STORE_MINIMUM = 'RAISED_TO_STORE_MINIMUM';
export const ABOVE_STORE_MAXIMUM = 'ABOVE_STORE_MAXIMUM';

/** No price range: purchases not available */
export const PLAY_NO_PURCHASE_REGIONS: readonly string[] = ['CU', 'IR', 'RU', 'SD', 'CN'];

/** "Rest of the world": individual prices can't be set, no range listed */
export const PLAY_REST_OF_WORLD_REGIONS: readonly string[] = [
  'AF', 'AD', 'AI', 'AQ', 'BB', 'BT', 'BV', 'IO', 'BN', 'BI', 'CF', 'CX', 'CC', 'CK', 'CW', 'TL', 'GQ', 'SZ', 'FK', 'TF', 'GG', 'GY', 'HM', 'IM',
  'JE', 'KI', 'XK', 'LS', 'MG', 'MW', 'MR', 'ME', 'MS', 'NR', 'NU', 'NF', 'PS', 'PN', 'BQ', 'SH', 'GS', 'SS', 'VC', 'ST', 'TK', 'TV', 'UM', 'EH',
];

export interface PlayPriceRange {
  currency: string;
  /** Lowest price Play accepts, in `currency` (as published) */
  min: Decimal;
  /** Highest price Play accepts without the raised limit, in `currency` (as published) */
  max: Decimal;
}

/** Region, currency, minimum, maximum, in the page's order */
export const PLAY_PRICE_RANGE_ROWS: ReadonlyArray<readonly [region: string, currency: string, min: Decimal, max: Decimal]> = [
  ['AG', 'USD', '0.05', '999.99'],
  ['AR', 'ARS', '74.75', '1494985.05'],
  ['AW', 'USD', '0.05', '999.99'],
  ['BS', 'USD', '0.05', '999.99'],
  ['BZ', 'USD', '0.05', '999.99'],
  ['BM', 'USD', '0.05', '999.99'],
  ['BO', 'BOB', '0.40', '11300.00'],
  ['BR', 'BRL', '0.30', '5200.00'],
  ['VG', 'USD', '0.05', '999.99'],
  ['CA', 'CAD', '0.10', '1380.00'],
  ['KY', 'USD', '0.05', '999.99'],
  ['CL', 'CLP', '50', '955000'],
  ['CO', 'COP', '221', '3920000'],
  ['CR', 'CRC', '35.00', '510000.00'],
  ['DM', 'USD', '0.05', '999.99'],
  ['DO', 'USD', '0.05', '999.99'],
  ['EC', 'USD', '0.05', '999.99'],
  ['SV', 'USD', '0.05', '999.99'],
  ['GD', 'USD', '0.05', '999.99'],
  ['GT', 'USD', '0.05', '999.99'],
  ['HT', 'USD', '0.05', '999.99'],
  ['HN', 'USD', '0.05', '999.99'],
  ['JM', 'USD', '0.05', '999.99'],
  ['MX', 'MXN', '1.20', '17200.00'],
  ['NI', 'USD', '0.05', '999.99'],
  ['PA', 'USD', '0.05', '999.99'],
  ['PY', 'PYG', '400', '7420000'],
  ['PE', 'PEN', '0.30', '3800.00'],
  ['KN', 'USD', '0.05', '999.99'],
  ['LC', 'USD', '0.05', '999.99'],
  ['TT', 'USD', '0.05', '999.99'],
  ['TC', 'USD', '0.05', '999.99'],
  ['US', 'USD', '0.05', '999.99'],
  ['UY', 'USD', '0.05', '999.99'],
  ['VE', 'USD', '0.05', '999.99'],
  ['AL', 'USD', '0.05', '999.99'],
  ['DZ', 'DZD', '7.90', '134500.00'],
  ['AO', 'USD', '0.05', '999.99'],
  ['AM', 'USD', '0.05', '999.99'],
  ['AT', 'EUR', '0.05', '940.00'],
  ['AZ', 'AZN', '0.08', '1699.99'],
  ['BH', 'USD', '0.05', '999.99'],
  ['BY', 'USD', '0.05', '999.99'],
  ['BE', 'EUR', '0.05', '940.00'],
  ['BJ', 'EUR', '0.05', '940.00'],
  ['BA', 'USD', '0.05', '999.99'],
  ['BW', 'USD', '0.05', '999.99'],
  ['BG', 'EUR', '0.05', '940.00'],
  ['BF', 'EUR', '0.05', '940.00'],
  ['CM', 'XAF', '30', '627340'],
  ['CV', 'USD', '0.05', '999.99'],
  ['TD', 'USD', '0.05', '999.99'],
  ['KM', 'USD', '0.05', '999.99'],
  ['CG', 'USD', '0.05', '999.99'],
  ['CD', 'USD', '0.05', '999.99'],
  ['HR', 'EUR', '0.05', '940.00'],
  ['CY', 'EUR', '0.05', '940.00'],
  ['CZ', 'CZK', '1.30', '23700.00'],
  ['CI', 'XOF', '30', '627341'],
  ['DK', 'DKK', '0.40', '7000.00'],
  ['DJ', 'USD', '0.05', '999.99'],
  ['EG', 'EGP', '0.90', '49000.00'],
  ['ER', 'USD', '0.05', '999.99'],
  ['EE', 'EUR', '0.05', '940.00'],
  ['ET', 'ETB', '7.92', '158478.42'],
  ['FI', 'EUR', '0.05', '940.00'],
  ['FR', 'EUR', '0.05', '940.00'],
  ['GA', 'EUR', '0.05', '940.00'],
  ['GM', 'USD', '0.05', '999.99'],
  ['GE', 'GEL', '0.20', '2700.00'],
  ['DE', 'EUR', '0.05', '940.00'],
  ['GH', 'GHS', '0.70', '13500.00'],
  ['GI', 'GBP', '0.05', '810.00'],
  ['GR', 'EUR', '0.05', '940.00'],
  ['GN', 'USD', '0.05', '999.99'],
  ['GW', 'EUR', '0.05', '940.00'],
  ['HU', 'HUF', '19', '370000'],
  ['IS', 'EUR', '0.05', '940.00'],
  ['IQ', 'IQD', '80', '1310000'],
  ['IE', 'EUR', '0.05', '940.00'],
  ['IL', 'ILS', '0.20', '3800.00'],
  ['IT', 'EUR', '0.05', '940.00'],
  ['JO', 'JOD', '0.050', '710.000'],
  ['KZ', 'KZT', '25.00', '450000.00'],
  ['KE', 'KES', '6.40', '134000.00'],
  ['KW', 'USD', '0.05', '999.99'],
  ['KG', 'USD', '0.05', '999.99'],
  ['LV', 'EUR', '0.05', '940.00'],
  ['LB', 'USD', '0.05', '999.99'],
  ['LR', 'USD', '0.05', '999.99'],
  ['LY', 'USD', '0.05', '999.99'],
  ['LI', 'CHF', '0.05', '920.00'],
  ['LT', 'EUR', '0.05', '940.00'],
  ['LU', 'EUR', '0.05', '940.00'],
  ['ML', 'EUR', '0.05', '940.00'],
  ['MT', 'EUR', '0.05', '940.00'],
  ['MU', 'USD', '0.05', '999.99'],
  ['MD', 'USD', '0.05', '999.99'],
  ['MC', 'EUR', '0.05', '940.00'],
  ['MA', 'MAD', '0.60', '10200.00'],
  ['MZ', 'USD', '0.05', '999.99'],
  ['NA', 'USD', '0.05', '999.99'],
  ['NL', 'EUR', '0.05', '940.00'],
  ['NE', 'EUR', '0.05', '940.00'],
  ['NG', 'NGN', '25.00', '1490000.00'],
  ['MK', 'USD', '0.05', '999.99'],
  ['NO', 'NOK', '0.50', '11000.00'],
  ['OM', 'USD', '0.05', '999.99'],
  ['PL', 'PLN', '0.25', '4100.00'],
  ['PT', 'EUR', '0.05', '940.00'],
  ['QA', 'QAR', '0.20', '3700.00'],
  ['RO', 'RON', '0.30', '5000.00'],
  ['RW', 'USD', '0.05', '999.99'],
  ['SM', 'EUR', '0.05', '940.00'],
  ['SA', 'SAR', '0.30', '3800.00'],
  ['SN', 'XOF', '30', '627341'],
  ['RS', 'RSD', '6.00', '110000.00'],
  ['SC', 'USD', '0.05', '999.99'],
  ['SL', 'USD', '0.05', '999.99'],
  ['SK', 'EUR', '0.05', '940.00'],
  ['SI', 'EUR', '0.05', '940.00'],
  ['SO', 'USD', '0.05', '999.99'],
  ['ZA', 'ZAR', '0.90', '19200.00'],
  ['ES', 'EUR', '0.05', '940.00'],
  ['SR', 'USD', '0.05', '999.99'],
  ['SE', 'SEK', '0.60', '10900.00'],
  ['CH', 'CHF', '0.05', '920.00'],
  ['TJ', 'USD', '0.05', '999.99'],
  ['TZ', 'TZS', '130.00', '2590000.00'],
  ['TG', 'EUR', '0.05', '940.00'],
  ['TN', 'USD', '0.05', '999.99'],
  ['TM', 'USD', '0.05', '999.99'],
  ['TR', 'TRY', '0.59', '51100.00'],
  ['UG', 'USD', '0.05', '999.99'],
  ['UA', 'UAH', '2.00', '39800.00'],
  ['AE', 'AED', '0.30', '3700.00'],
  ['GB', 'GBP', '0.05', '810.00'],
  ['UZ', 'UZS', '600.00', '11999880.00'],
  ['VA', 'EUR', '0.05', '940.00'],
  ['YE', 'USD', '0.05', '999.99'],
  ['ZM', 'USD', '0.05', '999.99'],
  ['ZW', 'USD', '0.05', '999.99'],
  ['AU', 'AUD', '0.10', '1550.00'],
  ['BD', 'BDT', '5.00', '110000.00'],
  ['KH', 'USD', '0.05', '999.99'],
  ['FJ', 'USD', '0.05', '999.99'],
  ['HK', 'HKD', '0.50', '7900.00'],
  ['IN', 'INR', '4.00', '84000.00'],
  ['ID', 'IDR', '1000', '16230000'],
  ['JP', 'JPY', '7', '155000'],
  ['LA', 'USD', '0.05', '999.99'],
  ['MO', 'MOP', '0.50', '8100.00'],
  ['MY', 'MYR', '0.30', '4800.00'],
  ['MV', 'USD', '0.05', '999.99'],
  ['FM', 'USD', '0.05', '999.99'],
  ['MN', 'MNT', '170.00', '3419965.00'],
  ['MM', 'MMK', '100', '2110000'],
  ['NP', 'USD', '0.05', '999.99'],
  ['NZ', 'NZD', '0.10', '1700.00'],
  ['PK', 'PKR', '10.00', '279000.00'],
  ['PG', 'USD', '0.05', '999.99'],
  ['PH', 'PHP', '3.00', '58000.00'],
  ['WS', 'USD', '0.05', '999.99'],
  ['SG', 'SGD', '0.10', '1370.00'],
  ['SB', 'USD', '0.05', '999.99'],
  ['KR', 'KRW', '70', '600000'],
  ['LK', 'LKR', '11.40', '300000.00'],
  ['TW', 'TWD', '2.00', '33000.00'],
  ['TH', 'THB', '2.00', '37000.00'],
  ['TO', 'USD', '0.05', '999.99'],
  ['VU', 'USD', '0.05', '999.99'],
  ['VN', 'VND', '1300', '25430000'],
];

/** PLAY_PRICE_RANGE_ROWS by region */
export const PLAY_PRICE_RANGES: Readonly<Record<string, PlayPriceRange>> = Object.freeze(
  Object.fromEntries(PLAY_PRICE_RANGE_ROWS.map(([region, currency, min, max]) => [region, Object.freeze({ currency, min, max })]))
);

export type PlayPriceRangeCheck =
  /** Within the range */
  | { status: 'ok'; region: string; range: PlayPriceRange }
  /** Below the region's minimum: send `amount` (the minimum) instead, with the warning */
  | { status: 'raised'; code: typeof RAISED_TO_STORE_MINIMUM; region: string; range: PlayPriceRange; amount: Decimal; message: string }
  /** Above the listed maximum: sent unchanged, with the warning (the account may have the raised limit) */
  | { status: 'aboveMaximum'; code: typeof ABOVE_STORE_MAXIMUM; region: string; range: PlayPriceRange; message: string }
  /** Not checked: no range for the region, a currency other than the table's, or no readable amount */
  | { status: 'unchecked'; region: string };

const show = (currency: string, amount: string) => `${currency} ${normalizeDecimal(amount)}`;

/**
 * Judge one region's price against Google Play's published range. `amount`
 * is a Decimal string in `currency`; nothing is converted, so a price in
 * another currency than the table's is not checked.
 */
export function checkPlayPriceRange(region: string, currency: string, amount: Decimal): PlayPriceRangeCheck {
  const range = PLAY_PRICE_RANGES[region];
  if (!range || range.currency !== currency || !isDecimalString(amount)) return { status: 'unchecked', region };
  const price = show(currency, amount);
  if (compareDecimal(amount, range.min) < 0) {
    const minimum = normalizeDecimal(range.min);
    return {
      status: 'raised',
      code: RAISED_TO_STORE_MINIMUM,
      region,
      range,
      amount: minimum,
      message: `${region}: ${price} is below Google Play's minimum of ${show(range.currency, minimum)} there; raised to ${show(range.currency, minimum)}`,
    };
  }
  if (compareDecimal(amount, range.max) > 0) {
    return {
      status: 'aboveMaximum',
      code: ABOVE_STORE_MAXIMUM,
      region,
      range,
      message: `${region}: ${price} is above Google Play's listed maximum of ${show(range.currency, range.max)}; Google refuses it unless the account has the raised limit (USD 10,000 or the local equivalent)`,
    };
  }
  return { status: 'ok', region, range };
}

/** A region's price note from the range check, for previews, plans and write responses */
export interface PlayPriceRangeWarning {
  regionCode: string;
  code: typeof RAISED_TO_STORE_MINIMUM | typeof ABOVE_STORE_MAXIMUM;
  message: string;
}

/** Google Play's Money shape (units as a string, nanos as an integer) */
export interface PlayMoney {
  currencyCode: string;
  units?: string;
  nanos?: number;
}

/**
 * The price to send for a region: raised to Google Play's published minimum
 * when below it (RAISED_TO_STORE_MINIMUM), otherwise unchanged; above the
 * maximum it is unchanged with ABOVE_STORE_MAXIMUM. A price that isn't
 * readable Money is returned as it is, unchecked.
 */
export function fitPlayPriceRange<M extends PlayMoney>(regionCode: string, price: M): { price: M; warning?: PlayPriceRangeWarning } {
  let amount: Decimal;
  try {
    amount = moneyToDecimal(price.units === undefined ? undefined : String(price.units), price.nanos);
  } catch {
    return { price };
  }
  const check = checkPlayPriceRange(regionCode, price.currencyCode, amount);
  if (check.status === 'raised') {
    const { units, nanos } = decimalToMoney(check.amount);
    return { price: { ...price, units, nanos }, warning: { regionCode, code: check.code, message: check.message } };
  }
  if (check.status === 'aboveMaximum') return { price, warning: { regionCode, code: check.code, message: check.message } };
  return { price };
}
