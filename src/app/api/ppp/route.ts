import { NextResponse } from 'next/server';
import { getCpiSeries, getHouseholdPPPMultipliers, getPPPMultipliers } from '@/lib/world-bank/ppp';
import { getImfPpp, type ImfPppSnapshot } from '@/lib/imf/client';
import { WORLD_BANK_HOUSEHOLD_FIGURE_CURRENCY, worldBankLiveFigures } from '@/lib/world-bank/figure-currency';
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
  type PppMeasureData,
} from '@/lib/pricing';
import { HOUSEHOLD_PPP_INDEX } from '@/lib/pricing/indexes/ppp-household';
import { PRICING_INDEX, LOCAL_CURRENCIES } from '@/lib/pricing/indexes/ppp';
import { BIG_MAC_INDEX, DEFAULT_BIG_MAC_MULTIPLIER } from '@/lib/pricing/indexes/big-mac';
import { NETFLIX_PRICE_INDEX, DEFAULT_NETFLIX_MULTIPLIER } from '@/lib/pricing/indexes/netflix';
import { getExchangeRates } from '@/lib/exchange-rates/client';
import { FALLBACK_EXCHANGE_RATES } from '@/lib/pricing/indexes/exchange-rates';
import { hasStoreTokenHeader } from '@/middleware/auth';

const FALLBACK_RATES_SNAPSHOT_DATE = REFERENCE_DATA.fallbackExchangeRates.asOf;

/**
 * How old each data set behind the index is (freshness badges in the UI).
 * `pppImf` is the live IMF WEO edition (when it was used); `ppp` the live
 * World Bank set (its base year) or the static snapshot; `pppHousehold` the
 * live World Bank household set or its static snapshot; `rates` the live
 * Open Exchange Rates timestamp or the fallback snapshot.
 */
function referenceFreshness(
  now: Date,
  ppp: { baseYear?: number; imf?: Pick<ImfPppSnapshot, 'edition' | 'lastModified' | 'fetchedAt'>; householdBaseYear?: number },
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
    ppp.householdBaseYear !== undefined
      ? checkFreshness({ id: 'pppHousehold', label: `Household consumption PPP (World Bank, live, ${ppp.householdBaseYear} data)`, asOf: `${ppp.householdBaseYear}-12-31` }, now)
      : checkFreshness(REFERENCE_DATA.pppHousehold, now),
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
  const [imfResult, pppResult, householdResult, ratesResult] = await Promise.allSettled([
    getImfPpp(forceRefresh),
    getPPPMultipliers(forceRefresh),
    getHouseholdPPPMultipliers(forceRefresh),
    getExchangeRates(),
  ]);
  if (imfResult.status === 'rejected') console.error('IMF WEO PPP error:', imfResult.reason);
  if (householdResult.status === 'rejected') console.error('World Bank household PPP error:', householdResult.reason);

  const imf = imfResult.status === 'fulfilled' ? imfResult.value : undefined;
  const worldBank = pppResult.status === 'fulfilled' ? pppResult.value : undefined;
  const householdLive = householdResult.status === 'fulfilled' ? householdResult.value : undefined;
  const liveSets: LivePppSet[] = [];
  if (imf) liveSets.push({ source: 'imf-weo', figures: imf.figures });
  if (worldBank) {
    // Each figure with the currency it is in (Liberia in US dollars, Sierra
    // Leone in new leones, ...); Somalia and Venezuela left out
    liveSets.push({ source: 'world-bank', figures: worldBankLiveFigures(worldBank.pppConversionFactors, worldBank.years ?? {}) });
  }
  const liveFigures = chooseLivePppFigures(liveSets);
  // Household consumption PPP (ppp-household): World Bank only (the IMF publishes none), each
  // figure in its own currency (Liberia and Somalia in US dollars, ...); Zimbabwe left out
  const householdFigures = householdLive
    ? worldBankLiveFigures(householdLive.pppConversionFactors, householdLive.years ?? {}, WORLD_BANK_HOUSEHOLD_FIGURE_CURRENCY)
    : {};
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
  const marketRateFor = (currencyCode: string | undefined): number | undefined => {
    const rate = currencyCode !== undefined && Object.hasOwn(exchangeRates.rates, currencyCode) ? exchangeRates.rates[currencyCode] : undefined;
    return typeof rate === 'number' && Number.isFinite(rate) && rate > 0 ? rate : undefined;
  };

  // Stale PPP factors: cap (used as they are, flagged) or inflate by CPI relative to the US.
  // Only live figures are inflated (the factor, then divided by today's rate). A static household
  // entry is a ratio from its data year: inflating it would assume the exchange rate never moved
  // since (PRI-271), so a stale one is used as it is and flagged, as under cap. One CPI request
  // covers both measures; a CPI failure is reported only on the block that had a figure to inflate.
  const currentYear = now.getUTCFullYear();
  const maxAgeYears = policy.maxAgeYears ?? DEFAULT_PPP_MAX_AGE_YEARS;
  /** Years of the stale live figures the route will judge: a rate to divide by, not the US */
  const staleLiveYears = (figures: Record<string, { year: number; currency?: string }>) =>
    Object.entries(figures)
      .filter(([region, f]) => region !== 'US' && currentYear - f.year > maxAgeYears && marketRateFor(f.currency ?? LOCAL_CURRENCIES[region]) !== undefined)
      .map(([, f]) => f.year);
  const gdpStaleYears = staleLiveYears(liveFigures);
  const householdStaleYears = staleLiveYears(householdFigures);
  const staleYears = [...gdpStaleYears, ...householdStaleYears];
  let cpi: Awaited<ReturnType<typeof getCpiSeries>> | undefined;
  let cpiFailed = false;
  if (policy.mode === 'inflate' && staleYears.length > 0) {
    try {
      cpi = await getCpiSeries(Math.min(...staleYears), now);
    } catch (error) {
      console.error('World Bank CPI error:', error);
      cpiFailed = true;
    }
  }
  const CPI_ERROR = 'CPI data unavailable: stale PPP factors are used as they are';
  const gdpCpiError = cpiFailed && gdpStaleYears.length > 0 ? CPI_ERROR : undefined;
  const householdCpiError = cpiFailed && householdStaleYears.length > 0 ? CPI_ERROR : undefined;
  type StaleRegion = { region: string; year: number; action: 'used' | 'inflated'; factorRatio?: number };
  /** The stale-PPP policy for one region's figure from `year`: the ratio to scale it by, and how it was judged */
  const judgeStale = (regionCode: string, year: number): { factorRatio: number; stale?: StaleRegion } => {
    if (regionCode === 'US') return { factorRatio: 1 };
    // The region and the US over the same years: up to the earlier of their latest CPI years
    const endYear = cpi ? Math.min(latestCpiYear(cpi[regionCode], year) ?? -Infinity, latestCpiYear(cpi.US, year) ?? -Infinity) : undefined;
    const adjustment = pppStalenessAdjustment(year, currentYear, policy, {
      ...(cpi && endYear !== undefined && Number.isFinite(endYear)
        ? { cpiRatio: cpiRatioSince(cpi[regionCode], year, endYear), baseCpiRatio: cpiRatioSince(cpi.US, year, endYear) }
        : {}),
    });
    // Past the limit (cap, or inflate without CPI): the stale figure is used as it is, flagged pppStale,
    // so the price carries a warning (board decision PRI-211: no skips)
    if (!adjustment.ok) return { factorRatio: 1, stale: { region: regionCode, year, action: 'used' } };
    if (adjustment.stale) return { factorRatio: adjustment.factorRatio, stale: { region: regionCode, year, action: 'inflated', factorRatio: adjustment.factorRatio } };
    return { factorRatio: 1 };
  };

  // Household consumption PPP per region: the live figure over its currency's market rate,
  // else the static household index (its own data year, same stale policy), else nothing
  // (calculateRegionalPrice then uses the default multiplier, with a warning)
  const householdStale: StaleRegion[] = [];
  const household: Record<string, PppMeasureData> = {};
  for (const regionCode of new Set([...Object.keys(HOUSEHOLD_PPP_INDEX), ...Object.keys(householdFigures)])) {
    const figure = Object.hasOwn(householdFigures, regionCode) ? householdFigures[regionCode] : undefined;
    const marketRate = figure ? marketRateFor(figure.currency ?? LOCAL_CURRENCIES[regionCode]) : undefined;
    if (figure && marketRate !== undefined) {
      const { factorRatio, stale } = judgeStale(regionCode, figure.year);
      if (stale) householdStale.push(stale);
      const factor = figure.factor * factorRatio;
      household[regionCode] = {
        pppMultiplier: factor / marketRate,
        pppConversionFactor: factor,
        marketExchangeRate: marketRate,
        source: 'world-bank',
        pppYear: figure.year,
        ...(stale ? { pppStale: true } : {}),
      };
      continue;
    }
    if (!Object.hasOwn(HOUSEHOLD_PPP_INDEX, regionCode)) continue;
    const entry = HOUSEHOLD_PPP_INDEX[regionCode];
    // Never inflated (see above): past the limit it is used as it is, flagged pppStale
    const stale = regionCode !== 'US' && currentYear - entry.year > maxAgeYears;
    if (stale) householdStale.push({ region: regionCode, year: entry.year, action: 'used' });
    household[regionCode] = { pppMultiplier: entry.pppMultiplier, source: 'static', pppYear: entry.year, ...(stale ? { pppStale: true } : {}) };
  }
  const householdCount = (source: PppMeasureData['source']) => Object.values(household).filter((h) => h.source === source).length;
  const householdMetadata = {
    source: 'world-bank' as const,
    indicator: 'PA.NUS.PRVT.PP',
    ...(householdLive ? { baseYear: householdLive.baseYear, fetchedAt: householdLive.fetchedAt.toISOString() } : { error: 'Live household PPP data unavailable: the static snapshot is used' }),
    worldBankRegions: householdCount('world-bank'),
    staticRegions: householdCount('static'),
    staleRegions: householdStale,
    ...(householdCpiError ? { cpiError: householdCpiError } : {}),
  };
  const withHousehold = <T extends object>(regionCode: string, entry: T): T & { household?: PppMeasureData } =>
    Object.hasOwn(household, regionCode) ? { ...entry, household: household[regionCode] } : entry;
  const freshnessFor = (ppp: { baseYear?: number; imf?: ImfPppSnapshot }) =>
    referenceFreshness(now, { ...ppp, ...(householdLive ? { householdBaseYear: householdLive.baseYear } : {}) }, { ...(exchangeRatesAsOf ? { asOf: exchangeRatesAsOf } : {}) });

  /** Both GDP sources failed (or merging threw): the static GDP index, household PPP as computed */
  const staticResponse = () => {
    const staticData: Record<string, {
      pppMultiplier: number;
      bigMacMultiplier?: number;
      netflixMultiplier?: number;
      source: 'static';
      household?: PppMeasureData;
    }> = {};

    for (const [regionCode, entry] of Object.entries(PRICING_INDEX)) {
      staticData[regionCode] = withHousehold(regionCode, {
        pppMultiplier: entry.pppMultiplier,
        bigMacMultiplier: BIG_MAC_INDEX[regionCode] ?? DEFAULT_BIG_MAC_MULTIPLIER,
        netflixMultiplier: NETFLIX_PRICE_INDEX[regionCode]?.multiplier ?? DEFAULT_NETFLIX_MULTIPLIER,
        source: 'static' as const,
      });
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
        householdPpp: householdMetadata,
        freshness: referenceFreshness(now, householdLive ? { householdBaseYear: householdLive.baseYear } : {}, {}),
      },
    });
  };

  if (pppResult.status === 'rejected' && imfResult.status === 'rejected') {
    console.error('PPP API error:', pppResult.reason);
    return staticResponse();
  }

  const staleRegions: StaleRegion[] = [];

  if (exchangeRatesError) {
    console.warn(
      `Exchange rates unavailable, falling back to ${FALLBACK_RATES_SNAPSHOT_DATE} snapshot:`,
      ratesResult.status === 'rejected' ? ratesResult.reason : undefined
    );
  }

  try {
    // Merge live PPP data with our static pricing index (static figures for regions without a live one)
    const mergedData: Record<string, {
      pppMultiplier: number;
      pppConversionFactor?: number;
      marketExchangeRate?: number;
      bigMacMultiplier?: number;
      netflixMultiplier?: number;
      source: LivePppSource | 'static';
      /** Data year of this region's live PPP factor (IMF WEO or World Bank, see source) */
      pppYear?: number;
      /** Older than the staleness policy allows: used as it is (with a warning), or inflated by CPI */
      pppStale?: boolean;
      /** Household consumption PPP (ppp-household strategy) */
      household?: PppMeasureData;
    }> = {};

    // Start with static data
    for (const [regionCode, entry] of Object.entries(PRICING_INDEX)) {
      mergedData[regionCode] = {
        pppMultiplier: entry.pppMultiplier,
        bigMacMultiplier: BIG_MAC_INDEX[regionCode] ?? DEFAULT_BIG_MAC_MULTIPLIER,
        netflixMultiplier: NETFLIX_PRICE_INDEX[regionCode]?.multiplier ?? DEFAULT_NETFLIX_MULTIPLIER,
        source: 'static',
      };
    }

    // Override with live data (IMF WEO, else World Bank) and calculate REAL PPP multipliers
    for (const [regionCode, figure] of Object.entries(liveFigures)) {
      // The figure's own currency when the source reports another one
      // (IMF_FIGURE_CURRENCY, WORLD_BANK_FIGURE_CURRENCY: LR in US dollars, BG in euros, ...)
      const marketRate = marketRateFor(figure.currency ?? LOCAL_CURRENCIES[regionCode]);
      const year = figure.year;
      if (marketRate === undefined) {
        // No currency or no rate to divide the figure by: keep the static index
        // entry (calculateRegionalPrice warns when there is none), never a
        // made-up ratio such as 1 / factor
        continue;
      }
      const { factorRatio, stale } = judgeStale(regionCode, year);
      if (stale) staleRegions.push(stale);
      const conversionFactor = figure.factor * factorRatio;

      // The real PPP multiplier: PPP_Factor / Market_Rate, used as it is (no
      // clamp): calculateRegionalPrice warns when it looks suspect
      const realPPPMultiplier = conversionFactor / marketRate;

      const yearFields = { pppYear: year, ...(stale ? { pppStale: true } : {}) };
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
          source: figure.source,
          ...yearFields,
        };
      }
    }
    for (const regionCode of Object.keys(mergedData)) mergedData[regionCode] = withHousehold(regionCode, mergedData[regionCode]);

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
        pppStaleness: { ...policy, regions: staleRegions, ...(gdpCpiError ? { error: gdpCpiError } : {}) },
        householdPpp: householdMetadata,
        freshness: freshnessFor({ ...(worldBank ? { baseYear: worldBank.baseYear } : {}), ...(imf ? { imf } : {}) }),
        ...(warning ? { warning } : {}),
        ...(exchangeRatesError ? { exchangeRatesError } : {}),
      },
    });
  } catch (error) {
    console.error('PPP API error:', error);
    return staticResponse();
  }
}
