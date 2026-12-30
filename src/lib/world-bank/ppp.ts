// World Bank API integration for PPP (Purchasing Power Parity) data: GDP PPP
// (PA.NUS.PPP) and household consumption PPP (PA.NUS.PRVT.PP)
// API Documentation: https://datahelpdesk.worldbank.org/knowledgebase/articles/889392

import { GOOGLE_PLAY_REGIONS } from '@/lib/google-play/types';
import { WORLD_BANK_TO_REGION } from './regions';

export interface PPPData {
  regionCode: string;
  pppConversionFactor: number;
  year: number;
}

export interface PPPMultipliers {
  /**
   * National currency per international dollar, as the World Bank reports it.
   * Not a price level: /api/ppp divides it by the market rate of the currency
   * it is in (WORLD_BANK_FIGURE_CURRENCY). There is deliberately no
   * US-relative ratio (1 / factor) here: it is in currency units, not an
   * index figure (PRI-168).
   */
  pppConversionFactors: Record<string, number>;
  /** The year of each region's PPP factor (World Bank's most recent non-empty value) */
  years: Record<string, number>;
  baseYear: number;
  fetchedAt: Date;
}

interface WorldBankResponse {
  page: number;
  pages: number;
  per_page: number;
  total: number;
  sourceid: string;
  lastupdated: string;
}

interface WorldBankDataPoint {
  indicator: { id: string; value: string };
  country: { id: string; value: string };
  countryiso3code: string;
  date: string;
  value: number | null;
  unit: string;
  obs_status: string;
  decimal: number;
}

const CACHE_DURATION_MS = 24 * 60 * 60 * 1000; // 24 hours

/** World Bank PPP indicators PricingKit reads (both national currency per international $) */
export const WORLD_BANK_PPP_INDICATORS = {
  /** PPP conversion factor, GDP: the ppp strategy's fallback after the IMF */
  gdp: 'PA.NUS.PPP',
  /** PPP conversion factor, private (household final) consumption: the ppp-household strategy */
  household: 'PA.NUS.PRVT.PP',
} as const;
export type WorldBankPppMeasure = keyof typeof WORLD_BANK_PPP_INDICATORS;

// Fetch PPP conversion factors from World Bank API (GDP PPP unless another measure is asked for)
export async function fetchPPPData(measure: WorldBankPppMeasure = 'gdp'): Promise<PPPData[]> {
  // mrnev=1 = most recent non-empty value
  // Using a more robust URL format for World Bank API v2
  // We'll try multiple URL variations to handle API changes or regional restrictions
  const indicator = WORLD_BANK_PPP_INDICATORS[measure];
  const urls = [
    `https://api.worldbank.org/v2/country/all/indicator/${indicator}?format=json&per_page=300&mrnev=1`,
    `https://api.worldbank.org/v2/en/country/all/indicator/${indicator}?format=json&per_page=300&mrnev=1`,
    `https://api.worldbank.org/v2/country/WLD;USA;DEU;FRA;GBR;JPN;CHN;IND;BRA;RUS;TUR;ARG;MEX/indicator/${indicator}?format=json&per_page=300&mrnev=1`,
  ];

  let lastError: Error | null = null;

  for (const url of urls) {
    try {
      const response = await fetch(url, {
        next: { revalidate: 86400 }, // Cache for 24 hours in Next.js
        signal: AbortSignal.timeout(10000), // 10s timeout
      });

      if (response.ok) {
        const data = await response.json();
        try {
          return processWorldBankResponse(data);
        } catch (e) {
          console.warn(`World Bank API: Failed to process response from ${url}:`, e);
          continue;
        }
      } else {
        const errorText = await response.text();
        console.warn(`World Bank API error (${response.status}) for ${url}: ${errorText}`);
      }
    } catch (e) {
      console.warn(`World Bank API: Request failed for ${url}:`, e);
      lastError = e instanceof Error ? e : new Error(String(e));
    }
  }

  throw lastError || new Error('All World Bank API URL variations failed');
}

function processWorldBankResponse(data: unknown): PPPData[] {
  // World Bank API returns [metadata, data] array
  if (!Array.isArray(data) || data.length < 2) {
    throw new Error('Invalid World Bank API response format');
  }

  const [, records] = data as [WorldBankResponse, WorldBankDataPoint[]];

  if (!Array.isArray(records)) {
    throw new Error('Invalid World Bank API data format');
  }

  const pppData: PPPData[] = [];

  for (const record of records) {
    if (record.value === null) continue;

    const regionCode = WORLD_BANK_TO_REGION[record.countryiso3code];
    if (!regionCode) continue;

    // Only include regions that Google Play supports
    if (!GOOGLE_PLAY_REGIONS.find(r => r.code === regionCode)) continue;

    pppData.push({
      regionCode,
      pppConversionFactor: record.value,
      year: parseInt(record.date, 10),
    });
  }

  return pppData;
}

/** How long a failed PPP fetch is remembered (no new request meanwhile) */
export const PPP_FAILURE_CACHE_MS = 5 * 60 * 1000;
/** A forced refresh is honoured at most this often per instance */
export const PPP_MIN_REFRESH_INTERVAL_MS = 10 * 60 * 1000;

/**
 * One World Bank PPP indicator with its own cache: data cached 24 hours,
 * concurrent callers share one in-flight request, a failure is remembered 5
 * minutes (cached data, if any, is served meanwhile; else the same error), a
 * forced refresh is honoured at most once per 10 minutes per instance.
 */
function worldBankPppSource(measure: WorldBankPppMeasure) {
  let cached: PPPMultipliers | null = null;
  let inFlight: Promise<PPPMultipliers> | null = null;
  let lastFailure: { at: number; error: unknown } | null = null;

  async function load(): Promise<PPPMultipliers> {
    try {
      const pppData = await fetchPPPData(measure);

      // Find US PPP factor (should be close to 1, but let's normalize)
      const usPPP = pppData.find(d => d.regionCode === 'US');
      if (!usPPP) {
        throw new Error('US PPP data not found');
      }

      const pppConversionFactors: Record<string, number> = {};
      const years: Record<string, number> = {};
      const baseYear = usPPP.year;

      for (const data of pppData) {
        // Store the raw PPP conversion factor
        // PPP conversion factor = local currency units per international dollar
        // This IS the "fair" exchange rate based on purchasing power
        // For PPP pricing: price_local = price_USD * pppConversionFactor
        pppConversionFactors[data.regionCode] = data.pppConversionFactor;
        if (Number.isFinite(data.year)) years[data.regionCode] = data.year;
        // The price level is PPP_Factor / Market_Exchange_Rate (8 TRY/$ PPP over
        // 32 TRY/$ market = 0.25), computed in /api/ppp, which has the rates
      }

      // Ensure US is exactly 1.0
      pppConversionFactors['US'] = 1.0;

      cached = { pppConversionFactors, years, baseYear, fetchedAt: new Date() };
      lastFailure = null;
      return cached;
    } catch (error) {
      console.error(`Failed to fetch PPP data (${WORLD_BANK_PPP_INDICATORS[measure]}) from World Bank:`, error);
      lastFailure = { at: Date.now(), error };
      // Return cached data if available, even if stale
      if (cached) return cached;
      throw error;
    }
  }

  return {
    get(forceRefresh: boolean): Promise<PPPMultipliers> {
      const age = cached ? Date.now() - cached.fetchedAt.getTime() : Infinity;
      const refresh = forceRefresh && age >= PPP_MIN_REFRESH_INTERVAL_MS;
      if (cached && age < CACHE_DURATION_MS && !refresh) return Promise.resolve(cached);
      if (lastFailure && Date.now() - lastFailure.at < PPP_FAILURE_CACHE_MS) {
        return cached ? Promise.resolve(cached) : Promise.reject(lastFailure.error);
      }
      if (!inFlight) {
        inFlight = load().finally(() => {
          inFlight = null;
        });
      }
      return inFlight;
    },
    reset(): void {
      cached = null;
      inFlight = null;
      lastFailure = null;
    },
  };
}

const gdpSource = worldBankPppSource('gdp');
const householdSource = worldBankPppSource('household');

/** Test-only: forget cached PPP data (both measures), failures and in-flight requests */
export function resetPPPCacheForTests(): void {
  gdpSource.reset();
  householdSource.reset();
}

/**
 * World Bank GDP PPP conversion factors (PA.NUS.PPP) per region, cached 24
 * hours. Concurrent callers share one in-flight request; after a failure no
 * request is sent for 5 minutes (cached data, if any, is served meanwhile;
 * else the same error); `forceRefresh` is honoured at most once per 10
 * minutes per instance.
 */
export function getPPPMultipliers(forceRefresh = false): Promise<PPPMultipliers> {
  return gdpSource.get(forceRefresh);
}

/**
 * World Bank household final consumption PPP conversion factors
 * (PA.NUS.PRVT.PP) per region, for the ppp-household strategy: the same
 * rules as getPPPMultipliers, with a cache of its own.
 */
export function getHouseholdPPPMultipliers(forceRefresh = false): Promise<PPPMultipliers> {
  return householdSource.get(forceRefresh);
}

// ---------------------------------------------------------------------------
// Consumer price inflation, for carrying stale PPP factors forward
// (src/lib/pricing/freshness.ts, the "inflate" policy).

/** Region -> year -> CPI (2010 = 100) */
export type CpiSeries = Record<string, Record<number, number>>;

/** How long a failed CPI fetch is remembered, so a World Bank outage isn't hit by every request */
export const CPI_FAILURE_CACHE_MS = 5 * 60 * 1000;

type CpiCacheEntry =
  | { key: string; state: 'pending'; promise: Promise<CpiSeries> }
  | { key: string; state: 'ok'; promise: Promise<CpiSeries>; at: number }
  | { key: string; state: 'failed'; promise: Promise<CpiSeries>; at: number };
let cpiCache: CpiCacheEntry | null = null;

/** Test-only: forget cached CPI data */
export function resetCpiCacheForTests(): void {
  cpiCache = null;
}

/**
 * Consumer price index series from the World Bank's FP.CPI.TOTL
 * (2010 = 100), every country from `fromYear` to this year, in one request.
 * Concurrent callers share one in-flight request; a result is cached 24
 * hours, a failure 5 minutes (callers get the same error meanwhile). Turn
 * the series into ratios with cpiRatioSince (pricing core).
 */
export function getCpiSeries(fromYear: number, now: Date = new Date()): Promise<CpiSeries> {
  const key = `${fromYear}:${now.getUTCFullYear()}`;
  const cached = cpiCache;
  if (cached && cached.key === key) {
    if (cached.state === 'pending') return cached.promise;
    const age = Date.now() - cached.at;
    if (cached.state === 'ok' && age < CACHE_DURATION_MS) return cached.promise;
    if (cached.state === 'failed' && age < CPI_FAILURE_CACHE_MS) return cached.promise;
  }
  const promise = fetchCpiSeries(fromYear, now.getUTCFullYear());
  const entry: CpiCacheEntry = { key, state: 'pending', promise };
  cpiCache = entry;
  promise.then(
    () => {
      if (cpiCache === entry) cpiCache = { key, state: 'ok', promise, at: Date.now() };
    },
    () => {
      if (cpiCache === entry) cpiCache = { key, state: 'failed', promise, at: Date.now() };
    }
  );
  return promise;
}

async function fetchCpiSeries(fromYear: number, currentYear: number): Promise<CpiSeries> {
  const url = `https://api.worldbank.org/v2/country/all/indicator/FP.CPI.TOTL?format=json&per_page=20000&date=${fromYear}:${currentYear}`;
  const response = await fetch(url, { next: { revalidate: 86400 }, signal: AbortSignal.timeout(10000) } as RequestInit);
  if (!response.ok) throw new Error(`World Bank CPI request failed (${response.status})`);
  const data = (await response.json()) as unknown;
  if (!Array.isArray(data) || data.length < 2 || !Array.isArray(data[1])) throw new Error('Invalid World Bank CPI response format');
  const series: CpiSeries = {};
  for (const record of data[1] as WorldBankDataPoint[]) {
    const region = WORLD_BANK_TO_REGION[record.countryiso3code];
    if (!region || typeof record.value !== 'number' || !Number.isFinite(record.value) || record.value <= 0) continue;
    (series[region] ??= {})[parseInt(record.date, 10)] = record.value;
  }
  return series;
}
