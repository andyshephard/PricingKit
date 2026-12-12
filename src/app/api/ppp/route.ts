import { NextResponse } from 'next/server';
import { getCpiSeries, getPPPMultipliers } from '@/lib/world-bank/ppp';
import { getImfPpp, type ImfPppSnapshot } from '@/lib/imf/client';
import { worldBankLiveFigures } from '@/lib/world-bank/figure-currency';
import {
  checkFreshness,
  cpiRatioSince,
  latestCpiYear,
  DEFAULT_PPP_MAX_AGE_YEARS,
  pppStalenessAdjustment,
  REFERENCE_DATA,
  type FreshnessEntry,
  type PppStalenessPolicy,
  chooseLivePppFigures,
  type LivePppSet,
  type LivePppSource,
} from '@/lib/pricing';
import { PRICING_INDEX, DEFAULT_PRICING_INDEX_ENTRY, LOCAL_CURRENCIES } from '@/lib/pricing/indexes/ppp';
import { BIG_MAC_INDEX, DEFAULT_BIG_MAC_MULTIPLIER } from '@/lib/pricing/indexes/big-mac';
import { NETFLIX_PRICE_INDEX, DEFAULT_NETFLIX_MULTIPLIER } from '@/lib/pricing/indexes/netflix';
import { getExchangeRates } from '@/lib/exchange-rates/client';
import { FALLBACK_EXCHANGE_RATES } from '@/lib/pricing/indexes/exchange-rates';
import { hasStoreTokenHeader } from '@/middleware/auth';

const FALLBACK_RATES_SNAPSHOT_DATE = REFERENCE_DATA.fallbackExchangeRates.asOf;

/**
 * How old each data set behind the index is (freshness badges in the UI).
 * `pppImf` is the live IMF WEO edition (when it was used); `ppp` the live
 * World Bank set (its base year) or the static snapshot; `rates` the live
 * Open Exchange Rates timestamp or the fallback snapshot.
 */
function referenceFreshness(
  now: Date,
  ppp: { baseYear?: number; imf?: Pick<ImfPppSnapshot, 'edition' | 'lastModified' | 'fetchedAt'> },
  rates: { asOf?: string }
): FreshnessEntry[] {
  return [
    ...(ppp.imf
      ? [
          checkFreshness(
            {
              id: 'pppImf',
              label: `PPP (IMF ${ppp.imf.edition ?? 'World Economic Outlook'}, live)`,
              asOf: ppp.imf.lastModified ?? ppp.imf.fetchedAt.slice(0, 10),
            },
            now
          ),
        ]
      : []),
    ppp.baseYear !== undefined
      ? checkFreshness({ id: 'ppp', label: `PPP (World Bank, live, ${ppp.baseYear} data)`, asOf: `${ppp.baseYear}-12-31` }, now)
      : checkFreshness(REFERENCE_DATA.ppp, now),
    checkFreshness(REFERENCE_DATA.bigmac, now),
    checkFreshness(REFERENCE_DATA.netflix, now),
    rates.asOf !== undefined
      ? checkFreshness({ id: 'exchangeRates', label: 'Exchange rates (Open Exchange Rates)', asOf: rates.asOf }, now)
      : checkFreshness(REFERENCE_DATA.fallbackExchangeRates, now),
    checkFreshness(REFERENCE_DATA.appleTiers, now),
  ];
}

/** ?pppStale=cap|inflate&pppMaxAge=<years>: what to do with countries whose PPP factor is old */
function stalenessPolicy(searchParams: URLSearchParams): PppStalenessPolicy | undefined {
  const mode = searchParams.get('pppStale') ?? 'cap';
  const maxAge = searchParams.get('pppMaxAge');
  if (mode !== 'cap' && mode !== 'inflate') return undefined;
  if (maxAge !== null && !/^\d{1,2}$/.test(maxAge)) return undefined;
  return { mode, maxAgeYears: maxAge === null ? DEFAULT_PPP_MAX_AGE_YEARS : Number(maxAge) };
}

export async function GET(request: Request) {
  const { searchParams } = new URL(request.url);
  const forceRefresh = searchParams.get('refresh') === 'true';
  const policy = stalenessPolicy(searchParams);
  if (!policy) {
    return NextResponse.json({ success: false, error: 'pppStale must be cap or inflate, and pppMaxAge a number of years' }, { status: 400 });
  }
  const now = new Date();

  // This endpoint is public (index checker), but ?refresh=true re-fetches
  // World Bank PPP. It needs a store token header that passes the shape
  // checks: a speed bump, not authentication (the token isn't verified). The
  // real limit is in getPPPMultipliers: at most one refresh per 10 minutes.
  // Exchange rates are never refreshed on request (daily snapshot / caches).
  if (forceRefresh && !hasStoreTokenHeader(request)) {
    return NextResponse.json(
      { success: false, error: 'Connect a store to force a refresh of PPP data.', code: 'REFRESH_NEEDS_STORE' },
      { status: 403 }
    );
  }

  // Run the fetches independently so one failed source does not nuke the
  // entire response with static fallback. PPP per region: IMF WEO, else World
  // Bank, else the static index (chooseLivePppFigures).
  const [imfResult, pppResult, ratesResult] = await Promise.allSettled([
    getImfPpp(forceRefresh),
    getPPPMultipliers(forceRefresh),
    getExchangeRates(),
  ]);
  if (imfResult.status === 'rejected') console.error('IMF WEO PPP error:', imfResult.reason);

  if (pppResult.status === 'rejected' && imfResult.status === 'rejected') {
    const error = pppResult.reason;
    console.error('PPP API error:', error);

    const staticData: Record<string, {
      pppMultiplier: number;
      bigMacMultiplier?: number;
      netflixMultiplier?: number;
      minPrice: number;
      suggestedRounding: number;
      source: 'static';
    }> = {};

    for (const [regionCode, entry] of Object.entries(PRICING_INDEX)) {
      staticData[regionCode] = {
        pppMultiplier: entry.pppMultiplier,
        bigMacMultiplier: BIG_MAC_INDEX[regionCode] ?? DEFAULT_BIG_MAC_MULTIPLIER,
        netflixMultiplier: NETFLIX_PRICE_INDEX[regionCode]?.multiplier ?? DEFAULT_NETFLIX_MULTIPLIER,
        minPrice: entry.minPrice,
        suggestedRounding: entry.suggestedRounding,
        source: 'static',
      };
    }

    return NextResponse.json({
      success: true,
      data: staticData,
      metadata: {
        baseYear: null,
        fetchedAt: new Date().toISOString(),
        worldBankRegions: 0,
        imfRegions: 0,
        totalRegions: Object.keys(staticData).length,
        fallback: true,
        error: 'Live PPP data unavailable',
        freshness: referenceFreshness(now, {}, {}),
      },
    });
  }

  const imf = imfResult.status === 'fulfilled' ? imfResult.value : undefined;
  const worldBank = pppResult.status === 'fulfilled' ? pppResult.value : undefined;
  const liveSets: LivePppSet[] = [];
  if (imf) liveSets.push({ source: 'imf-weo', figures: imf.figures });
  if (worldBank) {
    // Each figure with the currency it is in (Liberia in US dollars, Sierra
    // Leone in new leones, ...); Somalia and Venezuela left out
    liveSets.push({ source: 'world-bank', figures: worldBankLiveFigures(worldBank.pppConversionFactors, worldBank.years ?? {}) });
  }
  const liveFigures = chooseLivePppFigures(liveSets);
  // Raw upstream error is logged below; clients only get a generic message.
  const exchangeRatesError = ratesResult.status === 'rejected'
    ? 'Live exchange rates unavailable'
    : null;

  // Three-tier FX chain:
  //   1. Live (daily KV snapshot, or Open Exchange Rates with the operator key) — inside getExchangeRates.
  //   2. Stale memory/disk cache — also handled inside getExchangeRates.
  //   3. Static snapshot — applied here when the helper still rejects.
  // This keeps realPPPMultiplier = pppFactor / marketRate working even with
  // no live key, instead of falling back to the World Bank US-relative ratio.
  const exchangeRatesSource: 'live' | 'fallback' =
    ratesResult.status === 'fulfilled' ? 'live' : 'fallback';
  const exchangeRates =
    ratesResult.status === 'fulfilled'
      ? ratesResult.value
      : { base: 'USD', rates: FALLBACK_EXCHANGE_RATES };
  const exchangeRatesAsOf =
    ratesResult.status === 'fulfilled' && Number.isFinite(ratesResult.value.timestamp) ? new Date(ratesResult.value.timestamp * 1000).toISOString() : undefined;

  // Stale PPP factors: cap (use the static index instead) or inflate by CPI relative to the US
  const currentYear = now.getUTCFullYear();
  const staleYears = Object.values(liveFigures).map((f) => f.year).filter((y) => currentYear - y > (policy.maxAgeYears ?? DEFAULT_PPP_MAX_AGE_YEARS));
  let cpi: Awaited<ReturnType<typeof getCpiSeries>> | undefined;
  let cpiError: string | undefined;
  if (policy.mode === 'inflate' && staleYears.length > 0) {
    try {
      cpi = await getCpiSeries(Math.min(...staleYears), now);
    } catch (error) {
      console.error('World Bank CPI error:', error);
      cpiError = 'CPI data unavailable: stale PPP factors fall back to the static index';
    }
  }
  const staleRegions: Array<{ region: string; year: number; action: 'static' | 'inflated'; factorRatio?: number }> = [];

  if (exchangeRatesError) {
    console.warn(
      `Exchange rates unavailable, falling back to ${FALLBACK_RATES_SNAPSHOT_DATE} snapshot:`,
      ratesResult.status === 'rejected' ? ratesResult.reason : undefined
    );
  }

  try {
    // Merge live PPP data with our static pricing index (for min prices, rounding, etc.)
    const mergedData: Record<string, {
      pppMultiplier: number;
      pppConversionFactor?: number;
      marketExchangeRate?: number;
      bigMacMultiplier?: number;
      netflixMultiplier?: number;
      minPrice: number;
      suggestedRounding: number;
      source: LivePppSource | 'static';
      /** Data year of this region's live PPP factor (IMF WEO or World Bank, see source) */
      pppYear?: number;
      /** Older than the staleness policy allows: static index used, or the factor inflated by CPI */
      pppStale?: boolean;
    }> = {};

    // Start with static data
    for (const [regionCode, entry] of Object.entries(PRICING_INDEX)) {
      mergedData[regionCode] = {
        pppMultiplier: entry.pppMultiplier,
        bigMacMultiplier: BIG_MAC_INDEX[regionCode] ?? DEFAULT_BIG_MAC_MULTIPLIER,
        netflixMultiplier: NETFLIX_PRICE_INDEX[regionCode]?.multiplier ?? DEFAULT_NETFLIX_MULTIPLIER,
        minPrice: entry.minPrice,
        suggestedRounding: entry.suggestedRounding,
        source: 'static',
      };
    }

    // Override with live data (IMF WEO, else World Bank) and calculate REAL PPP multipliers
    for (const [regionCode, figure] of Object.entries(liveFigures)) {
      let conversionFactor = figure.factor;
      // The figure's own currency when the source reports another one
      // (IMF_FIGURE_CURRENCY, WORLD_BANK_FIGURE_CURRENCY: LR in US dollars, BG in euros, ...)
      const currencyCode = figure.currency ?? LOCAL_CURRENCIES[regionCode];
      const marketRate = currencyCode !== undefined && Object.hasOwn(exchangeRates.rates, currencyCode) ? exchangeRates.rates[currencyCode] : undefined;
      const year = figure.year;
      if (!(typeof marketRate === 'number' && Number.isFinite(marketRate) && marketRate > 0)) {
        // No currency or no rate to divide the figure by: keep the static index
        // entry (calculateRegionalPrice warns when there is none), never a
        // made-up ratio such as 1 / factor
        continue;
      }
      if (regionCode !== 'US') {
        // The region and the US over the same years: up to the earlier of their latest CPI years
        const endYear = cpi ? Math.min(latestCpiYear(cpi[regionCode], year) ?? -Infinity, latestCpiYear(cpi.US, year) ?? -Infinity) : undefined;
        const adjustment = pppStalenessAdjustment(year, currentYear, policy, {
          ...(cpi && endYear !== undefined && Number.isFinite(endYear)
            ? { cpiRatio: cpiRatioSince(cpi[regionCode], year, endYear), baseCpiRatio: cpiRatioSince(cpi.US, year, endYear) }
            : {}),
        });
        if (!adjustment.ok) {
          // Too old to use: keep the static index entry for this region, flagged
          staleRegions.push({ region: regionCode, year, action: 'static' });
          const entry = PRICING_INDEX[regionCode] ?? { ...DEFAULT_PRICING_INDEX_ENTRY, regionCode };
          mergedData[regionCode] = {
            pppMultiplier: entry.pppMultiplier,
            bigMacMultiplier: BIG_MAC_INDEX[regionCode] ?? DEFAULT_BIG_MAC_MULTIPLIER,
            netflixMultiplier: NETFLIX_PRICE_INDEX[regionCode]?.multiplier ?? DEFAULT_NETFLIX_MULTIPLIER,
            minPrice: entry.minPrice,
            suggestedRounding: entry.suggestedRounding,
            source: 'static',
            pppYear: year,
            pppStale: true,
          };
          continue;
        }
        if (adjustment.stale) {
          conversionFactor = conversionFactor * adjustment.factorRatio;
          staleRegions.push({ region: regionCode, year, action: 'inflated', factorRatio: adjustment.factorRatio });
        }
      }

      // The real PPP multiplier: PPP_Factor / Market_Rate, used as it is (no
      // clamp): calculateRegionalPrice warns when it looks suspect
      const realPPPMultiplier = conversionFactor / marketRate;

      const yearFields = { pppYear: year, ...(staleRegions.some((r) => r.region === regionCode) ? { pppStale: true } : {}) };
      if (mergedData[regionCode]) {
        mergedData[regionCode].pppMultiplier = realPPPMultiplier;
        mergedData[regionCode].pppConversionFactor = conversionFactor;
        mergedData[regionCode].marketExchangeRate = marketRate;
        mergedData[regionCode].source = figure.source;
        Object.assign(mergedData[regionCode], yearFields);
      } else {
        // New region from live data not in our static data
        mergedData[regionCode] = {
          pppMultiplier: realPPPMultiplier,
          pppConversionFactor: conversionFactor,
          marketExchangeRate: marketRate,
          bigMacMultiplier: BIG_MAC_INDEX[regionCode] ?? DEFAULT_BIG_MAC_MULTIPLIER,
          netflixMultiplier: NETFLIX_PRICE_INDEX[regionCode]?.multiplier ?? DEFAULT_NETFLIX_MULTIPLIER,
          minPrice: DEFAULT_PRICING_INDEX_ENTRY.minPrice,
          suggestedRounding: DEFAULT_PRICING_INDEX_ENTRY.suggestedRounding,
          source: figure.source,
          ...yearFields,
        };
      }
    }

    const warning =
      exchangeRatesSource === 'fallback'
        ? `Using static exchange rates from ${FALLBACK_RATES_SNAPSHOT_DATE} (live source unavailable).`
        : undefined;

    const regionsFrom = (source: LivePppSource) => Object.values(mergedData).filter((d) => d.source === source).length;
    const pppSources = [
      ...(imf ? [{ source: 'imf-weo' as const, ...(imf.edition ? { edition: imf.edition } : {}), ...(imf.lastModified ? { lastModified: imf.lastModified } : {}), fetchedAt: imf.fetchedAt, regions: regionsFrom('imf-weo') }] : []),
      ...(worldBank ? [{ source: 'world-bank' as const, baseYear: worldBank.baseYear, fetchedAt: worldBank.fetchedAt.toISOString(), regions: regionsFrom('world-bank') }] : []),
    ];

    return NextResponse.json({
      success: true,
      data: mergedData,
      metadata: {
        // The US figure's year from the first live source (IMF WEO when available)
        baseYear: liveFigures.US?.year ?? worldBank?.baseYear ?? null,
        fetchedAt: imf?.fetchedAt ?? worldBank?.fetchedAt.toISOString() ?? now.toISOString(),
        /** Regions priced from each live source (after the stale-PPP policy) */
        imfRegions: regionsFrom('imf-weo'),
        worldBankRegions: regionsFrom('world-bank'),
        pppSources,
        totalRegions: Object.keys(mergedData).length,
        exchangeRatesSource,
        exchangeRatesSnapshotDate:
          exchangeRatesSource === 'fallback' ? FALLBACK_RATES_SNAPSHOT_DATE : undefined,
        ...(exchangeRatesAsOf ? { exchangeRatesAsOf } : {}),
        pppStaleness: { ...policy, regions: staleRegions, ...(cpiError ? { error: cpiError } : {}) },
        freshness: referenceFreshness(now, { ...(worldBank ? { baseYear: worldBank.baseYear } : {}), ...(imf ? { imf } : {}) }, { ...(exchangeRatesAsOf ? { asOf: exchangeRatesAsOf } : {}) }),
        ...(warning ? { warning } : {}),
        ...(exchangeRatesError ? { exchangeRatesError } : {}),
      },
    });
  } catch (error) {
    console.error('PPP API error:', error);

    // Fallback to static data
    const staticData: Record<string, {
      pppMultiplier: number;
      bigMacMultiplier?: number;
      netflixMultiplier?: number;
      minPrice: number;
      suggestedRounding: number;
      source: 'static';
    }> = {};

    for (const [regionCode, entry] of Object.entries(PRICING_INDEX)) {
      staticData[regionCode] = {
        pppMultiplier: entry.pppMultiplier,
        bigMacMultiplier: BIG_MAC_INDEX[regionCode] ?? DEFAULT_BIG_MAC_MULTIPLIER,
        netflixMultiplier: NETFLIX_PRICE_INDEX[regionCode]?.multiplier ?? DEFAULT_NETFLIX_MULTIPLIER,
        minPrice: entry.minPrice,
        suggestedRounding: entry.suggestedRounding,
        source: 'static',
      };
    }

    return NextResponse.json({
      success: true,
      data: staticData,
      metadata: {
        baseYear: null,
        fetchedAt: new Date().toISOString(),
        worldBankRegions: 0,
        imfRegions: 0,
        totalRegions: Object.keys(staticData).length,
        fallback: true,
        error: 'Live PPP data unavailable',
        freshness: referenceFreshness(now, {}, {}),
      },
    });
  }
}
