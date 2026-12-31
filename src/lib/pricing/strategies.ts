// Pricing strategies: turn one base price into a price per region.
// Framework-free (no Next.js / React imports, no network); part of the pricing core.
import type { Money } from '../google-play/types';
import { GOOGLE_PLAY_REGIONS, parseMoney } from '../google-play/types';
import { DEFAULT_PRICING_INDEX_ENTRY, getPricingIndexEntry, LOCAL_CURRENCIES, PRICING_INDEX } from './indexes/ppp';
import { DEFAULT_HOUSEHOLD_PPP_MULTIPLIER, getHouseholdPppMultiplier, hasHouseholdPppEntry } from './indexes/ppp-household';
import { getBigMacMultiplier } from './indexes/big-mac';
import { getNetflixMultiplier } from './indexes/netflix';
import { FALLBACK_EXCHANGE_RATES } from './indexes/exchange-rates';
import { alpha3ToAlpha2 } from '../apple-connect/territories';
import { applyRounding, type GetTiersForCurrency, type RoundingMode } from './rounding';
import { MAX_STRATEGY_TARGET } from './strategy-options';
import { REFERENCE_DATA } from './freshness';
import { formatRate } from './convert-fixed';
import { localTaxAdjustment, type LocalTaxFactors, type LocalTaxSource } from './local-tax';

export {
  applyRounding,
  isZeroDecimalCurrency,
  roundDownToPriceEnding,
  type GetTiersForCurrency,
  type RoundingMode,
  type RoundingTier,
} from './rounding';

export type PricingStrategy = 'direct' | 'ppp' | 'ppp-household' | 'bigmac' | 'netflix' | 'custom';

// Dynamic exchange rates from API (passed to calculation functions)
export interface DynamicExchangeRates {
  rates: Record<string, number>;
  base: string;
  fetchedAt: string;
}


// Convert a region code to alpha-2 format (handles both alpha-2 and alpha-3)
function toAlpha2(regionCode: string): string {
  // If it's 3 characters, try to convert from alpha-3 to alpha-2
  if (regionCode.length === 3) {
    const alpha2 = alpha3ToAlpha2(regionCode);
    return alpha2 || regionCode;
  }
  return regionCode;
}

// Get the currency for a region
// If actualCurrencies is provided (from API), use that; otherwise fall back to static data
function getCurrencyForRegion(regionCode: string, actualCurrencies?: Record<string, string>): string {
  // Prefer actual currency from API if available (supports both alpha-2 and alpha-3)
  if (actualCurrencies?.[regionCode]) {
    return actualCurrencies[regionCode];
  }
  // Fall back to our static mapping (using alpha-2)
  const alpha2Code = toAlpha2(regionCode);
  const region = GOOGLE_PLAY_REGIONS.find((r) => r.code === alpha2Code);
  return region?.currency || 'USD';
}

// Get exchange rate for a currency (USD to local)
// Prefers dynamic rates from API, falls back to static rates.
// Returns undefined when no rate is known - callers must treat that as an
// error for the region, never as USD parity.
function getExchangeRate(
  currencyCode: string,
  dynamicRates?: DynamicExchangeRates
): number | undefined {
  if (currencyCode === 'USD') return 1;
  // Prefer dynamic rates from API
  const dynamicRate = dynamicRates?.rates[currencyCode];
  if (isUsableRate(dynamicRate)) {
    return dynamicRate;
  }
  // Fall back to static rates
  const fallbackRate = FALLBACK_EXCHANGE_RATES[currencyCode];
  return isUsableRate(fallbackRate) ? fallbackRate : undefined;
}

/**
 * The store's own conversion out of US dollars, per region, for currencies the
 * exchange rates lack: Google Play's price conversion (convertRegionPrices of a
 * USD price) or the App Store's equalizations of a USA price point. Regions are
 * keyed as the caller keys them (alpha-2 for Play, alpha-3 for the App Store).
 */
export interface StoreExchangeRates {
  store: 'google-play' | 'app-store';
  /** The region's billing currency and units of it per US dollar, tax excluded */
  regions: Record<string, { currency: string; unitsPerUsd: number }>;  /**
   * The local tax factors read with the same figures (PRI-265, alpha-2 ->
   * customer price over tax-exclusive price, US-relative): the opt-in
   * local-tax adjustment. Absent when none could be read.
   */
  taxFactors?: Record<string, number>;
}

/** Where a price's exchange rate came from: the rates passed in, the store's conversion, or the built-in fallback table */
export type ExchangeRateSource = 'live' | 'store' | 'fallback';

export interface ExchangeRateOptions {
  store?: StoreExchangeRates;
  /**
   * Where a currency missing from `dynamicExchangeRates` is looked for, in
   * order. Default: the store's conversion, then the fallback table (the web
   * app). The CLI plans offline first: ['fallback', 'store'].
   */
  order?: readonly ('store' | 'fallback')[];
  /** What `dynamicExchangeRates` is, in warnings ("the live exchange rates" by default) */
  primaryLabel?: string;
  /**
   * Opt-in local-tax adjustment (PRI-265): the store's tax factors. The
   * strategy price is multiplied by the territory's factor over the base
   * territory's before rounding; a territory without one is priced without it,
   * with a warning. Absent: no adjustment.
   */
  localTax?: LocalTaxFactors;
}

const STORE_RATE_LABEL: Record<StoreExchangeRates['store'], string> = {
  'google-play': "Google Play's own price conversion",
  'app-store': "the App Store's price equalizations",
};
const FALLBACK_RATE_LABEL = "PricingKit's built-in fallback rates";

interface ResolvedRate {
  rate: number;
  source: ExchangeRateSource;
}

/** A store rate for `currency`: the region's own, else another region's billed in the same currency (sorted, so it's stable) */
function storeRate(store: StoreExchangeRates | undefined, currency: string, regionCode: string | undefined): number | undefined {
  if (!store) return undefined;
  const candidates = regionCode ? [regionCode, toAlpha2(regionCode)] : [];
  for (const region of candidates) {
    const entry = store.regions[region];
    if (entry?.currency === currency && isUsableRate(entry.unitsPerUsd)) return entry.unitsPerUsd;
  }
  for (const region of Object.keys(store.regions).sort()) {
    const entry = store.regions[region];
    if (entry.currency === currency && isUsableRate(entry.unitsPerUsd)) return entry.unitsPerUsd;
  }
  return undefined;
}

/**
 * Units of `currency` per US dollar: the rates passed in, else (in
 * `options.order`) the store's conversion and the fallback table. Never 1.0
 * for a currency nobody has a rate for: undefined.
 */
function resolveExchangeRate(
  currencyCode: string,
  regionCode: string | undefined,
  dynamicRates: DynamicExchangeRates | undefined,
  options: ExchangeRateOptions
): ResolvedRate | undefined {
  if (currencyCode === 'USD') return { rate: 1, source: 'live' };
  const dynamicRate = dynamicRates?.rates[currencyCode];
  if (isUsableRate(dynamicRate)) return { rate: dynamicRate, source: 'live' };
  for (const source of options.order ?? ['store', 'fallback']) {
    const rate = source === 'store' ? storeRate(options.store, currencyCode, regionCode) : FALLBACK_EXCHANGE_RATES[currencyCode];
    if (isUsableRate(rate)) return { rate, source };
  }
  return undefined;
}

/**
 * Units of `currency` per US dollar for one region, with where it came from:
 * `dynamicRates`, else (in `options.order`, store then fallback by default)
 * the store's conversion and the built-in fallback table. Undefined when
 * nobody has a rate: never 1.0. USD is 1 (`live`).
 */
export function exchangeRateFor(
  currencyCode: string,
  regionCode: string | undefined,
  dynamicRates: Pick<DynamicExchangeRates, 'rates'> | undefined,
  options: ExchangeRateOptions = {}
): { rate: number; source: ExchangeRateSource } | undefined {
  return resolveExchangeRate(currencyCode, regionCode, dynamicRates as DynamicExchangeRates | undefined, options);
}

/** What a rate source is, in warnings: "Google Play's own price conversion", "PricingKit's built-in fallback rate (2026-02-01)" */
export function exchangeRateSourceLabel(source: ExchangeRateSource, options: ExchangeRateOptions = {}): string {
  if (source === 'store' && options.store) return STORE_RATE_LABEL[options.store.store];
  if (source === 'fallback') return `PricingKit's built-in fallback rate (${REFERENCE_DATA.fallbackExchangeRates.asOf})`;
  return options.primaryLabel ?? 'the live exchange rates';
}

/** "the live exchange rates, Google Play's own price conversion or PricingKit's built-in fallback rates" */
export function exchangeRateSourcesLabel(options: ExchangeRateOptions = {}): string {
  return rateSourcesLabel(options);
}

/** "DE: no exchange rate for EUR in the live exchange rates; used Google Play's own price conversion (1 USD = 0.92 EUR)" */
function rateWarning(regionCode: string, currencyCode: string, resolved: ResolvedRate, options: ExchangeRateOptions): string | undefined {
  if (resolved.source === 'live') return undefined;
  const used =
    resolved.source === 'store'
      ? STORE_RATE_LABEL[options.store!.store]
      : `PricingKit's built-in fallback rate (${REFERENCE_DATA.fallbackExchangeRates.asOf})`;
  return `${regionCode}: no exchange rate for ${currencyCode} in ${options.primaryLabel ?? 'the live exchange rates'}; used ${used} (1 USD = ${formatRate(resolved.rate)} ${currencyCode})`;
}

/** "the live exchange rates, Google Play's own price conversion or PricingKit's built-in fallback rates" */
function rateSourcesLabel(options: ExchangeRateOptions): string {
  const labels = [options.primaryLabel ?? 'the live exchange rates'];
  for (const source of options.order ?? ['store', 'fallback']) {
    if (source === 'store' && options.store) labels.push(STORE_RATE_LABEL[options.store.store]);
    if (source === 'fallback') labels.push(FALLBACK_RATE_LABEL);
  }
  return labels.length === 1 ? labels[0] : `${labels.slice(0, -1).join(', ')} or ${labels[labels.length - 1]}`;
}

function isUsableRate(rate: number | undefined): rate is number {
  return rate !== undefined && Number.isFinite(rate) && rate > 0;
}

/**
 * Index figures are used as they are: a region's multiplier is
 * index(region) / index(base region), never clamped or overridden. A region
 * whose own figure relative to the US falls outside this range gets a warning
 * (`suspectFigureWarning`), never a different price.
 */
export const SUSPECT_MULTIPLIER_RANGE = { min: 0.1, max: 2.0 } as const;

const INDEX_LABELS = { ppp: 'PPP', 'ppp-household': 'Household consumption PPP', bigmac: 'Big Mac index', netflix: 'Netflix index' } as const;

function suspectFigureWarning(regionCode: string, index: keyof typeof INDEX_LABELS, usRelative: number): string | undefined {
  const { min, max } = SUSPECT_MULTIPLIER_RANGE;
  if (Number.isFinite(usRelative) && usRelative >= min && usRelative <= max) return undefined;
  const why =
    index === 'ppp' || index === 'ppp-household'
      ? 'the figure may be off, for example if the currency moved a lot since the PPP data year'
      : 'the figure may be off, for example if the currency moved a lot since the index was taken';
  return `${regionCode}: ${INDEX_LABELS[index]} figure ${formatFigure(usRelative)}x the US level is outside ${min.toFixed(1)} to ${max.toFixed(1)}; ${why}. The price was not adjusted.`;
}

function formatFigure(value: number): string {
  if (!Number.isFinite(value)) return String(value);
  return value >= 0.01 ? value.toFixed(2) : value.toPrecision(2);
}


// Get the actual local currency for a region (what World Bank PPP is based on)
function getLocalCurrencyForRegion(regionCode: string): string {
  return LOCAL_CURRENCIES[regionCode] || 'USD';
}

export interface CalculatedPrice {
  regionCode: string;
  currencyCode: string;
  price: Money;
  rawPrice: number;
  /** The multiplier applied to the base price (before exchange rate) */
  multiplier: number;
  /** Source of the multiplier data */
  multiplierSource?: 'imf-weo' | 'world-bank' | 'big-mac' | 'netflix' | 'static' | 'custom' | 'direct';
  /** The exchange rate from USD to local currency */
  exchangeRate: number;
  /** The PPP-adjusted price in USD (before currency conversion) */
  adjustedUsdPrice: number;
  /**
   * Set when no price could be calculated for this region. The price is
   * zero and must not be applied; show the region as flagged instead.
   */
  error?: CalculatedPriceError;
  /** Human-readable explanation of `error` */
  errorMessage?: string;
  /** Where `exchangeRate` came from (a store conversion or the fallback table also adds a warning saying so) */
  exchangeRateSource?: ExchangeRateSource;
  /** Non-fatal issues (e.g. a suspect index figure, an exchange rate not from the live rates) */
  warnings?: string[];
  /** The local-tax factor applied (territory over base), when the adjustment applied (PRI-265) */
  localTaxFactor?: number;
  /** Where `localTaxFactor` came from */
  localTaxSource?: LocalTaxSource;
  /** The price as it would be without the local-tax adjustment (rounded the same way) */
  priceWithoutLocalTax?: Money;
}

/** MISSING_EXCHANGE_RATE: no rate anywhere; PRICE_TOO_LARGE: the figure is above MAX_STRATEGY_TARGET (PRI-272) */
export type CalculatedPriceError = 'MISSING_EXCHANGE_RATE' | 'PRICE_TOO_LARGE';

/** Drop regions whose price couldn't be calculated (never apply a 0 / parity price) */
export function filterApplicablePrices<T extends Pick<CalculatedPrice, 'error'>>(prices: T[]): T[] {
  return prices.filter((p) => !p.error);
}

// Dynamic PPP data from /api/ppp (IMF WEO, else World Bank, else the static index)
export interface DynamicPPPData {
  [regionCode: string]: {
    pppMultiplier: number;
    pppConversionFactor?: number;
    /**
     * Snapshot of the local-currency market exchange rate captured by /api/ppp
     * at the same moment as `pppConversionFactor`. Used as the divisor when
     * computing the real PPP multiplier so the numerator (PPP factor) and
     * denominator come from a single API snapshot. Falls back to live OER rates.
     */
    marketExchangeRate?: number;
    bigMacMultiplier?: number;
    netflixMultiplier?: number;
    source: 'imf-weo' | 'world-bank' | 'static';
    /** Data year of the live PPP factor (IMF WEO or World Bank, see source) */
    pppYear?: number;
    /** The factor was older than the staleness policy allows: used as it is (with a warning), or inflated by CPI */
    pppStale?: boolean;
    /**
     * Household final consumption PPP (World Bank PA.NUS.PRVT.PP, else the
     * static HOUSEHOLD_PPP_INDEX), for the ppp-household strategy. The same
     * fields as the GDP measure above; absent = the static index here.
     */
    household?: PppMeasureData;
  };
}

/** One PPP measure for a region, as /api/ppp reports it */
export interface PppMeasureData {
  /** Price level relative to the US: PPP factor / market rate (or the static index figure) */
  pppMultiplier: number;
  /** Live PPP conversion factor, national currency per international $ */
  pppConversionFactor?: number;
  /** The market rate /api/ppp divided the factor by (same snapshot) */
  marketExchangeRate?: number;
  source: 'imf-weo' | 'world-bank' | 'static';
  /** Data year of the figure */
  pppYear?: number;
  /** Older than the staleness policy allows: used as it is (with a warning), or inflated by CPI */
  pppStale?: boolean;
}

/**
 * A region's PPP multiplier relative to the base region, for one PPP
 * measure. With a live conversion factor: factor / market rate of the
 * region's local currency (the /api/ppp snapshot rate, else the rates
 * passed in), over the base region's same ratio. Without one, or without a
 * local rate: the measure's static figures. Index figures are used as they
 * are (PRI-26); a region with no figure at all gets the default multiplier
 * and a warning, never a skip.
 */
function pppMeasurePrice(input: {
  regionCode: string;
  alpha2Code: string;
  alpha2BaseRegion: string;
  region: Omit<PppMeasureData, 'source'> & { source?: PppMeasureData['source'] } | undefined;
  base: Omit<PppMeasureData, 'source'> & { source?: PppMeasureData['source'] } | undefined;
  staticMultiplier: number;
  baseStaticMultiplier: number;
  hasStaticEntry: boolean;
  defaultMultiplier: number;
  label: string;
  dynamicExchangeRates: DynamicExchangeRates | undefined;
}): { multiplier: number; source: NonNullable<CalculatedPrice['multiplierSource']>; usRelativeFigure: number; warnings: string[] } {
  const { regionCode, region, base } = input;
  const warnings: string[] = [];
  const pppMultiplier = region?.pppMultiplier ?? input.staticMultiplier;
  const basePppMultiplier = base?.pppMultiplier ?? input.baseStaticMultiplier;
  const factor = region?.pppConversionFactor;
  // The PPP factor is in the region's local currency (LOCAL_CURRENCIES; /api/ppp has already
  // divided figures in another currency). Prefer the snapshot rate /api/ppp paired with it.
  const localRate = region?.marketExchangeRate ?? getExchangeRate(getLocalCurrencyForRegion(input.alpha2Code), input.dynamicExchangeRates);
  let result: { multiplier: number; source: NonNullable<CalculatedPrice['multiplierSource']>; usRelativeFigure: number };
  if (factor !== undefined && localRate !== undefined) {
    const baseLocalRate = base?.marketExchangeRate ?? getExchangeRate(getLocalCurrencyForRegion(input.alpha2BaseRegion), input.dynamicExchangeRates);
    const baseFactor = base?.pppConversionFactor;
    const baseReal = baseLocalRate && baseFactor ? baseFactor / baseLocalRate : basePppMultiplier;
    // The PPP price in the local currency, converted to USD at the market rate
    const raw = factor / localRate;
    result = { multiplier: raw / baseReal, source: region?.source ?? 'world-bank', usRelativeFigure: raw };
  } else {
    // No live factor (or no rate to convert it out of the local currency): the static figures
    result = { multiplier: pppMultiplier / basePppMultiplier, source: 'static', usRelativeFigure: pppMultiplier };
    if (factor === undefined && region === undefined && !input.hasStaticEntry) {
      warnings.push(`${regionCode}: no ${input.label === 'PPP' ? 'PPP' : input.label.charAt(0).toLowerCase() + input.label.slice(1)} figure in the built-in index; the default multiplier ${input.defaultMultiplier} was used. Check this price.`);
    }
  }
  if (region?.pppStale) {
    warnings.push(
      `${regionCode}: ${input.label} data${region.pppYear !== undefined ? ` from ${region.pppYear}` : ''} is older than the staleness limit; the price may be off if prices or the currency moved since.`
    );
  }
  return { ...result, warnings };
}

// Calculate regional price based on strategy
export function calculateRegionalPrice(
  basePrice: number,
  regionCode: string,
  strategy: PricingStrategy,
  rounding: RoundingMode = 'nearest-tier',
  customMultiplier?: number,
  dynamicPPPData?: DynamicPPPData,
  actualCurrencies?: Record<string, string>, // Currencies from API
  dynamicExchangeRates?: DynamicExchangeRates, // Exchange rates from API
  baseCurrency: string = 'USD', // The currency of the basePrice
  baseRegion: string = 'US', // The region the basePrice is defined for
  getTiersForCurrency?: GetTiersForCurrency, // Optional tier ladder per currency (Apple)
  rateOptions: ExchangeRateOptions = {} // The store's conversion and the order rates are looked up in
): CalculatedPrice {
  // Convert to alpha-2 for lookups (handles both alpha-2 and alpha-3 inputs)
  const alpha2Code = toAlpha2(regionCode);
  const alpha2BaseRegion = toAlpha2(baseRegion);

  // Use actual currency from API if available, otherwise fall back to static data
  const currencyCode = getCurrencyForRegion(regionCode, actualCurrencies);
  const regionRate = resolveExchangeRate(currencyCode, regionCode, dynamicExchangeRates, rateOptions);
  const baseRate = resolveExchangeRate(baseCurrency, baseRegion, dynamicExchangeRates, rateOptions);
  const maybeExchangeRate = regionRate?.rate;
  const baseExchangeRate = baseRate?.rate;

  // Free (0) base price: skip all calculations and return 0 for every region
  // (free is free in any currency, so a missing rate doesn't matter here)
  if (basePrice === 0) {
    return {
      regionCode,
      currencyCode,
      price: parseMoney(0, currencyCode),
      rawPrice: 0,
      multiplier: 1.0,
      multiplierSource: 'direct',
      exchangeRate: maybeExchangeRate ?? 0,
      adjustedUsdPrice: 0,
    };
  }

  // No rate anywhere (live, store, fallback): never USD parity or a zero price;
  // the region is left for a price set by hand
  if (maybeExchangeRate === undefined || baseExchangeRate === undefined) {
    const missing = maybeExchangeRate === undefined ? currencyCode : baseCurrency;
    console.warn(`[Currency] No exchange rate for ${missing}; ${regionCode} needs a manual price`);
    return {
      regionCode,
      currencyCode,
      price: parseMoney(0, currencyCode),
      rawPrice: 0,
      multiplier: 0,
      multiplierSource: undefined,
      exchangeRate: 0,
      adjustedUsdPrice: 0,
      error: 'MISSING_EXCHANGE_RATE',
      errorMessage: `No exchange rate for ${missing} in ${rateSourcesLabel(rateOptions)}: set this price by hand`,
    };
  }
  const exchangeRate = maybeExchangeRate;

  // Normalize basePrice to USD if it's in a different currency
  const baseUsdPrice = basePrice / baseExchangeRate;

  // Use dynamic PPP data if available (try both original and alpha-2 codes), otherwise fall back to static
  const dynamicEntry = dynamicPPPData?.[regionCode] ?? dynamicPPPData?.[alpha2Code];
  const staticEntry = getPricingIndexEntry(alpha2Code);

  // Get base region PPP data for relative normalization
  const baseDynamicEntry = dynamicPPPData?.[baseRegion] ?? dynamicPPPData?.[alpha2BaseRegion];
  const baseStaticEntry = getPricingIndexEntry(alpha2BaseRegion);

  let calculatedPrice: number;
  let effectiveMultiplier: number = 1.0;
  let multiplierSource: CalculatedPrice['multiplierSource'] = 'direct';
  // The region's own index figure relative to the US (checked for suspect values below)
  let usRelativeFigure: number | undefined;
  const figureWarnings: string[] = [];

  // Get Big Mac multiplier (from dynamic data or static, using alpha-2 for lookup)
  const bigMacMultiplier = dynamicEntry?.bigMacMultiplier ?? getBigMacMultiplier(alpha2Code);
  const baseBigMacMultiplier = baseDynamicEntry?.bigMacMultiplier ?? getBigMacMultiplier(alpha2BaseRegion);
  const netflixMultiplier = dynamicEntry?.netflixMultiplier ?? getNetflixMultiplier(alpha2Code);
  const baseNetflixMultiplier = baseDynamicEntry?.netflixMultiplier ?? getNetflixMultiplier(alpha2BaseRegion);

  switch (strategy) {
    case 'direct':
      // Same USD value everywhere - just convert currency using market exchange rate
      calculatedPrice = baseUsdPrice * exchangeRate;
      effectiveMultiplier = 1.0;
      multiplierSource = 'direct';
      break;
    case 'ppp':
    case 'ppp-household': {
      // PPP strategies: adjust prices by purchasing power parity, GDP PPP
      // (ppp: IMF WEO, else World Bank PA.NUS.PPP) or household consumption PPP
      // (ppp-household: World Bank PA.NUS.PRVT.PP). See pppMeasurePrice.
      const household = strategy === 'ppp-household';
      const measure = pppMeasurePrice({
        regionCode,
        alpha2Code,
        alpha2BaseRegion,
        region: household ? dynamicEntry?.household : dynamicEntry,
        base: household ? baseDynamicEntry?.household : baseDynamicEntry,
        staticMultiplier: household ? getHouseholdPppMultiplier(alpha2Code) : staticEntry.pppMultiplier,
        baseStaticMultiplier: household ? getHouseholdPppMultiplier(alpha2BaseRegion) : baseStaticEntry.pppMultiplier,
        hasStaticEntry: household ? hasHouseholdPppEntry(alpha2Code) : Object.hasOwn(PRICING_INDEX, alpha2Code),
        defaultMultiplier: household ? DEFAULT_HOUSEHOLD_PPP_MULTIPLIER : DEFAULT_PRICING_INDEX_ENTRY.pppMultiplier,
        label: INDEX_LABELS[strategy],
        dynamicExchangeRates,
      });
      effectiveMultiplier = measure.multiplier;
      calculatedPrice = baseUsdPrice * effectiveMultiplier * exchangeRate;
      multiplierSource = measure.source;
      usRelativeFigure = measure.usRelativeFigure;
      figureWarnings.push(...measure.warnings);
      break;
    }
    case 'bigmac':
      // Big Mac Index strategy: use multiplier normalized to base region
      effectiveMultiplier = bigMacMultiplier / baseBigMacMultiplier;
      calculatedPrice = baseUsdPrice * effectiveMultiplier * exchangeRate;
      multiplierSource = 'big-mac';
      usRelativeFigure = bigMacMultiplier;
      break;
    case 'netflix':
      // Netflix Price Index strategy: use multiplier normalized to base region
      effectiveMultiplier = netflixMultiplier / baseNetflixMultiplier;
      calculatedPrice = baseUsdPrice * effectiveMultiplier * exchangeRate;
      multiplierSource = 'netflix';
      usRelativeFigure = netflixMultiplier;
      break;
    case 'custom':
      // Use provided custom multiplier with exchange rate
      calculatedPrice = baseUsdPrice * (customMultiplier ?? 1.0) * exchangeRate;
      effectiveMultiplier = customMultiplier ?? 1.0;
      multiplierSource = 'custom';
      break;
    default:
      calculatedPrice = baseUsdPrice * exchangeRate;
      effectiveMultiplier = 1.0;
      multiplierSource = 'direct';
  }

  // Opt-in local-tax adjustment (PRI-265): after the multiplier and exchange
  // rate, before rounding, so rounding and snapping act on the final price
  const tiersForCurrency = getTiersForCurrency?.(currencyCode);
  const localTax = rateOptions.localTax
    ? localTaxAdjustment(rateOptions.localTax, [regionCode, alpha2Code], [baseRegion, alpha2BaseRegion])
    : undefined;
  // Too large to be a price (PRI-272): checked before rounding, which turns the
  // float into a Decimal (x9 modes, local tax) and can't from 1e21 up; a float
  // stops holding minor units long before that
  const finalFigure = localTax?.factor !== undefined ? calculatedPrice * localTax.factor : calculatedPrice;
  if (!(finalFigure <= MAX_STRATEGY_TARGET)) {
    return {
      regionCode,
      currencyCode,
      price: parseMoney(0, currencyCode),
      rawPrice: 0,
      multiplier: effectiveMultiplier,
      multiplierSource,
      exchangeRate,
      exchangeRateSource: regionRate!.source,
      adjustedUsdPrice: baseUsdPrice * effectiveMultiplier,
      error: 'PRICE_TOO_LARGE',
      errorMessage: `the ${strategy} strategy gave ${currencyCode} ${finalFigure.toPrecision(3)}, too large to be a price`,
    };
  }
  let priceWithoutLocalTax: Money | undefined;
  if (localTax?.factor !== undefined) {
    priceWithoutLocalTax = parseMoney(applyRounding(calculatedPrice, rounding, currencyCode, tiersForCurrency), currencyCode);
    calculatedPrice *= localTax.factor;
  }

  // Apply rounding (with optional tier ladder for nearest-tier mode)
  calculatedPrice = applyRounding(
    calculatedPrice,
    rounding,
    currencyCode,
    tiersForCurrency
  );

  // No index minimum (board decision on PRI-179): the price is the index figure, then
  // rounding and snapping; the stores' own minimums apply.
  const warnings: string[] = [];
  const regionRateWarning = rateWarning(regionCode, currencyCode, regionRate!, rateOptions);
  if (regionRateWarning) warnings.push(regionRateWarning);
  const baseRateWarning = baseCurrency === currencyCode ? undefined : rateWarning(regionCode, baseCurrency, baseRate!, rateOptions);
  if (baseRateWarning) warnings.push(baseRateWarning);
  warnings.push(...figureWarnings);
  if (localTax) warnings.push(...localTax.warnings);
  if (usRelativeFigure !== undefined && (strategy === 'ppp' || strategy === 'ppp-household' || strategy === 'bigmac' || strategy === 'netflix')) {
    const suspect = suspectFigureWarning(regionCode, strategy, usRelativeFigure);
    if (suspect) warnings.push(suspect);
  }

  // The PPP-adjusted USD price before currency conversion
  const adjustedUsdPrice = baseUsdPrice * effectiveMultiplier;

  return {
    regionCode,
    currencyCode,
    price: parseMoney(calculatedPrice, currencyCode),
    rawPrice: calculatedPrice,
    multiplier: effectiveMultiplier,
    multiplierSource,
    exchangeRate,
    exchangeRateSource: regionRate!.source,
    adjustedUsdPrice,
    ...(warnings.length > 0 ? { warnings } : {}),
    ...(localTax?.factor !== undefined
      ? { localTaxFactor: localTax.factor, localTaxSource: localTax.source, priceWithoutLocalTax }
      : {}),
  };
}

/**
 * The PPP multiplier of a region relative to the base region, exactly as the
 * PPP strategy would apply it (dynamic World Bank data when given, else the
 * static index). Fills custom-strategy territories the table leaves out, so
 * they are priced from PPP rather than a silent 1.0. When the PPP strategy
 * can't price the region (no exchange rate), the static index ratio is used:
 * the custom price then carries the same missing-rate flag anyway.
 */
export function pppFillMultiplier(
  regionCode: string,
  baseRegion: string,
  dynamicPPPData?: DynamicPPPData,
  actualCurrencies?: Record<string, string>,
  dynamicExchangeRates?: DynamicExchangeRates,
  baseCurrency: string = 'USD',
  rateOptions: ExchangeRateOptions = {} // the same store / fallback rate lookup as the priced rows (PRI-197)
): number {
  if (toAlpha2(regionCode) === toAlpha2(baseRegion)) return 1;
  const ppp = calculateRegionalPrice(1, regionCode, 'ppp', 'none', undefined, dynamicPPPData, actualCurrencies, dynamicExchangeRates, baseCurrency, baseRegion, undefined, rateOptions);
  if (!ppp.error && Number.isFinite(ppp.multiplier) && ppp.multiplier > 0) return ppp.multiplier;
  return getPricingIndexEntry(toAlpha2(regionCode)).pppMultiplier / getPricingIndexEntry(toAlpha2(baseRegion)).pppMultiplier;
}

// Calculate prices for multiple regions
export function calculateBulkPrices(
  basePrice: number,
  regionCodes: string[],
  strategy: PricingStrategy,
  rounding: RoundingMode = 'nearest-tier',
  customMultipliers?: Record<string, number>,
  dynamicPPPData?: DynamicPPPData,
  actualCurrencies?: Record<string, string>, // Currencies from Google Play API
  dynamicExchangeRates?: DynamicExchangeRates, // Exchange rates from API
  baseCurrency: string = 'USD', // The currency of the basePrice
  baseRegion: string = 'US', // The region the basePrice is defined for
  getTiersForCurrency?: GetTiersForCurrency, // Optional tier ladder per currency (Apple)
  rateOptions: ExchangeRateOptions = {} // The store's conversion and the order rates are looked up in
): CalculatedPrice[] {
  return regionCodes.map((regionCode) => {
    const customMultiplier = customMultipliers?.[regionCode];
    return calculateRegionalPrice(
      basePrice,
      regionCode,
      strategy,
      rounding,
      customMultiplier,
      dynamicPPPData,
      actualCurrencies,
      dynamicExchangeRates,
      baseCurrency,
      baseRegion,
      getTiersForCurrency,
      rateOptions
    );
  });
}

// Get all available region codes
export function getAllRegionCodes(): string[] {
  return GOOGLE_PLAY_REGIONS.map((r) => r.code);
}

// Calculate percentage change between two prices
export function calculatePriceChange(oldPrice: number, newPrice: number): number {
  if (oldPrice === 0) return newPrice > 0 ? 100 : 0;
  return ((newPrice - oldPrice) / oldPrice) * 100;
}

// Format price change as string
export function formatPriceChange(change: number): string {
  const sign = change >= 0 ? '+' : '';
  return `${sign}${change.toFixed(0)}%`;
}
