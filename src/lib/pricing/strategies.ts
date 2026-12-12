// Pricing strategies: turn one base price into a price per region.
// Framework-free (no Next.js / React imports, no network); part of the pricing core.
import type { Money } from '../google-play/types';
import { GOOGLE_PLAY_REGIONS, parseMoney } from '../google-play/types';
import { DEFAULT_PRICING_INDEX_ENTRY, getPricingIndexEntry, LOCAL_CURRENCIES, PRICING_INDEX } from './indexes/ppp';
import { getBigMacMultiplier } from './indexes/big-mac';
import { getNetflixMultiplier } from './indexes/netflix';
import { FALLBACK_EXCHANGE_RATES } from './indexes/exchange-rates';
import { alpha3ToAlpha2 } from '../apple-connect/territories';
import { applyRounding, currencyScale, type GetTiersForCurrency, type RoundingMode } from './rounding';

export {
  applyRounding,
  isZeroDecimalCurrency,
  roundDownToPriceEnding,
  type GetTiersForCurrency,
  type RoundingMode,
  type RoundingTier,
} from './rounding';

export type PricingStrategy = 'direct' | 'ppp' | 'bigmac' | 'netflix' | 'custom';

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

const INDEX_LABELS = { ppp: 'PPP', bigmac: 'Big Mac index', netflix: 'Netflix index' } as const;

function suspectFigureWarning(regionCode: string, index: keyof typeof INDEX_LABELS, usRelative: number): string | undefined {
  const { min, max } = SUSPECT_MULTIPLIER_RANGE;
  if (Number.isFinite(usRelative) && usRelative >= min && usRelative <= max) return undefined;
  const why =
    index === 'ppp'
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
  /** Non-fatal issues (e.g. minimum price not enforced) */
  warnings?: string[];
}

export type CalculatedPriceError = 'MISSING_EXCHANGE_RATE';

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
    minPrice: number;
    suggestedRounding: number;
    source: 'imf-weo' | 'world-bank' | 'static';
    /** Data year of the live PPP factor (IMF WEO or World Bank, see source) */
    pppYear?: number;
    /** The factor was older than the staleness policy allows (static index used, or inflated by CPI) */
    pppStale?: boolean;
  };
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
  getTiersForCurrency?: GetTiersForCurrency // Optional tier ladder per currency (Apple)
): CalculatedPrice {
  // Convert to alpha-2 for lookups (handles both alpha-2 and alpha-3 inputs)
  const alpha2Code = toAlpha2(regionCode);
  const alpha2BaseRegion = toAlpha2(baseRegion);

  // Use actual currency from API if available, otherwise fall back to static data
  const currencyCode = getCurrencyForRegion(regionCode, actualCurrencies);
  const maybeExchangeRate = getExchangeRate(currencyCode, dynamicExchangeRates);
  const baseExchangeRate = getExchangeRate(baseCurrency, dynamicExchangeRates);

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

  // Without both rates the price would silently be USD parity - flag the region instead
  if (maybeExchangeRate === undefined || baseExchangeRate === undefined) {
    const missing = maybeExchangeRate === undefined ? currencyCode : baseCurrency;
    console.warn(`[Currency] No exchange rate for ${missing}; ${regionCode} not priced`);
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
      errorMessage: `No exchange rate available for ${missing}`,
    };
  }
  const exchangeRate = maybeExchangeRate;

  // Normalize basePrice to USD if it's in a different currency
  const baseUsdPrice = basePrice / baseExchangeRate;

  // Use dynamic PPP data if available (try both original and alpha-2 codes), otherwise fall back to static
  const dynamicEntry = dynamicPPPData?.[regionCode] ?? dynamicPPPData?.[alpha2Code];
  const staticEntry = getPricingIndexEntry(alpha2Code);
  const pppConversionFactor = dynamicEntry?.pppConversionFactor;
  const pppMultiplier = dynamicEntry?.pppMultiplier ?? staticEntry.pppMultiplier;
  const minPrice = dynamicEntry?.minPrice ?? staticEntry.minPrice;

  // Get base region PPP data for relative normalization
  const baseDynamicEntry = dynamicPPPData?.[baseRegion] ?? dynamicPPPData?.[alpha2BaseRegion];
  const baseStaticEntry = getPricingIndexEntry(alpha2BaseRegion);
  const basePppMultiplier = baseDynamicEntry?.pppMultiplier ?? baseStaticEntry.pppMultiplier;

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
      // PPP strategy: adjust prices based on purchasing power parity
      //
      // The World Bank PPP conversion factor is in LOCAL CURRENCY units per international $.
      // For example, Ukraine PPP factor ~9.34 means 9.34 UAH = 1 international $.
      //
      // If billing currency matches local currency:
      //   price = baseUsdPrice × pppFactor
      //
      // If billing currency differs (e.g., Apple bills Ukraine in USD, not UAH):
      //   1. Calculate PPP price in local currency: baseUsdPrice × pppFactor = price in UAH
      //   2. Convert to billing currency: price in UAH / localExchangeRate = price in USD
      //   Formula: price = baseUsdPrice × pppFactor / localExchangeRate × billingExchangeRate
      
      // Get the World Bank's expected local currency for this region. Prefer the
      // snapshot rate from /api/ppp (paired with the PPP factor) so the multiplier's
      // numerator and denominator come from one API call; fall back to live OER.
      const localCurrency = getLocalCurrencyForRegion(alpha2Code);
      const localExchangeRate = dynamicEntry?.marketExchangeRate
        ?? getExchangeRate(localCurrency, dynamicExchangeRates);
      const hasLocalExchangeRate = localExchangeRate !== undefined;

      if (pppConversionFactor !== undefined) {
        // If we have dynamic PPP data, we use the real multiplier (PPP_Factor / Market_Rate)
        // BUT we must normalize it relative to the base region's multiplier
        const baseLocalCurrency = getLocalCurrencyForRegion(alpha2BaseRegion);
        const baseLocalExchangeRate = baseDynamicEntry?.marketExchangeRate
          ?? getExchangeRate(baseLocalCurrency, dynamicExchangeRates);
        const basePppConversionFactor = baseDynamicEntry?.pppConversionFactor;

        let baseRealMultiplier = basePppMultiplier;
        if (baseLocalExchangeRate && basePppConversionFactor) {
          baseRealMultiplier = basePppConversionFactor / baseLocalExchangeRate;
        }

        if (currencyCode === localCurrency && hasLocalExchangeRate) {
          // Billing currency matches local currency. Use the snapshot rate for the
          // multiplier denominator; keep the live OER rate for the final output
          // conversion so the displayed price tracks today's market.
          const rawRealMultiplier = pppConversionFactor / localExchangeRate;
          effectiveMultiplier = rawRealMultiplier / baseRealMultiplier;
          calculatedPrice = baseUsdPrice * effectiveMultiplier * exchangeRate;
          multiplierSource = dynamicEntry?.source ?? 'world-bank';
          usRelativeFigure = rawRealMultiplier;
        } else {
          // Billing currency differs from local currency
          if (!hasLocalExchangeRate) {
            // Can't convert the PPP factor out of the local currency: use the static index
            effectiveMultiplier = pppMultiplier / basePppMultiplier;
            calculatedPrice = baseUsdPrice * effectiveMultiplier * exchangeRate;
            multiplierSource = 'static';
            usRelativeFigure = pppMultiplier;
          } else {
            // The PPP price in the local currency, converted to USD at the market rate
            const rawRealMultiplier = pppConversionFactor / localExchangeRate;
            effectiveMultiplier = rawRealMultiplier / baseRealMultiplier;
            calculatedPrice = baseUsdPrice * effectiveMultiplier * exchangeRate;
            multiplierSource = dynamicEntry?.source ?? 'world-bank';
            usRelativeFigure = rawRealMultiplier;
          }
        }
      } else {
        // No PPP conversion factor available - use static multiplier normalized to base region
        effectiveMultiplier = pppMultiplier / basePppMultiplier;
        calculatedPrice = baseUsdPrice * effectiveMultiplier * exchangeRate;
        multiplierSource = 'static';
        usRelativeFigure = pppMultiplier;
        if (dynamicEntry === undefined && !Object.hasOwn(PRICING_INDEX, alpha2Code)) {
          figureWarnings.push(
            `${regionCode}: no PPP figure in the built-in index; the default multiplier ${DEFAULT_PRICING_INDEX_ENTRY.pppMultiplier} was used. Check this price.`
          );
        }
      }
      if (dynamicEntry?.pppStale) {
        figureWarnings.push(
          `${regionCode}: PPP data${dynamicEntry.pppYear !== undefined ? ` from ${dynamicEntry.pppYear}` : ''} is older than the staleness limit; the price may be off if prices or the currency moved since.`
        );
      }
      break;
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

  // Apply rounding (with optional tier ladder for nearest-tier mode)
  const tiersForCurrency = getTiersForCurrency?.(currencyCode);
  calculatedPrice = applyRounding(
    calculatedPrice,
    rounding,
    currencyCode,
    tiersForCurrency
  );

  // Enforce the index's minimum price (minPrice is in local currency, convert if billing currency differs).
  // Never for custom: the user's own table is the price they asked for (PRI-43).
  const minPriceLocalCurrency = getLocalCurrencyForRegion(alpha2Code);
  let adjustedMinPrice: number | undefined = strategy === 'custom' ? undefined : minPrice;
  const warnings: string[] = [...figureWarnings];
  if (usRelativeFigure !== undefined && (strategy === 'ppp' || strategy === 'bigmac' || strategy === 'netflix')) {
    const suspect = suspectFigureWarning(regionCode, strategy, usRelativeFigure);
    if (suspect) warnings.push(suspect);
  }

  if (adjustedMinPrice !== undefined && currencyCode !== minPriceLocalCurrency) {
    // Convert minPrice from local currency to billing currency
    const minPriceLocalRate = getExchangeRate(minPriceLocalCurrency, dynamicExchangeRates);
    if (minPriceLocalRate === undefined) {
      // Don't guess a minimum at USD parity; skip it and say so
      adjustedMinPrice = undefined;
      warnings.push(`Minimum price not enforced: no exchange rate for ${minPriceLocalCurrency}`);
    } else {
      // minPrice in local / local rate = minPrice in USD, then * billing rate
      adjustedMinPrice = (minPrice / minPriceLocalRate) * exchangeRate;
    }
  }

  if (adjustedMinPrice !== undefined && calculatedPrice < adjustedMinPrice) {
    // Say so: the plan's target is no longer what the strategy gave
    const scale = currencyScale(currencyCode);
    warnings.push(
      `Raised to the minimum price ${adjustedMinPrice.toFixed(scale)} ${currencyCode} (was ${calculatedPrice.toFixed(scale)} ${currencyCode})`
    );
    calculatedPrice = adjustedMinPrice;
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
    adjustedUsdPrice,
    ...(warnings.length > 0 ? { warnings } : {}),
  };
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
  getTiersForCurrency?: GetTiersForCurrency // Optional tier ladder per currency (Apple)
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
      getTiersForCurrency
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
