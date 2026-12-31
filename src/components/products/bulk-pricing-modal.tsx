'use client';

import { pppSourceLabel, pppSourceSummary, type HouseholdPppInfo, type PppSourceInfo } from '@/components/pricing/ppp-source';
import { HouseholdPppStrategyOption } from '@/components/pricing/household-ppp-option';
import { ReferenceDataBadges, referenceDataFor } from '@/components/pricing/reference-data-badges';
import type { FreshnessEntry } from '@/lib/pricing';
import { CustomMultipliersInput, CustomStrategyOption, FilledMarker, useCustomMultipliers } from '@/components/pricing/custom-multipliers';
import { customPricing } from '@/components/pricing/custom-fill';
import { useState, useMemo, useEffect, useCallback } from 'react';
import { Calculator, Globe, TrendingDown, RefreshCw, Hamburger, Tv, Loader2, ArrowUpDown, ChevronUp, ChevronDown, AlertTriangle } from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Checkbox } from '@/components/ui/checkbox';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { ScrollArea } from '@/components/ui/scroll-area';
import { ReviewDialog } from '@/components/pricing/review-dialog';
import { priceWarnings } from '@/components/pricing/price-warnings';
import { playPriceRangeWarnings, raiseToPlayMinimum } from '@/components/pricing/play-price-range';
import { RegionPriceWarnings } from '@/components/pricing/region-price-warnings';
import { LocalTaxOption } from '@/components/pricing/local-tax-option';
import { localTaxDetail, withLocalTax } from '@/components/pricing/local-tax';
import { isReviewStale, selectedRegionPrices, STALE_REVIEW_MESSAGE, takeReviewSnapshot, type ReviewSnapshot } from '@/components/pricing/review-snapshot';
import { Badge } from '@/components/ui/badge';
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from '@/components/ui/tooltip';
import type { Money, InAppProduct } from '@/lib/google-play/types';
import type { AppleProductPrice } from '@/lib/apple-connect/types';
import {
  GOOGLE_PLAY_REGIONS,
  formatMoney,
  moneyToNumber,
  parseMoney,
} from '@/lib/google-play/types';
import { getSupportedAppleTerritories, getTerritoryByAlpha3, alpha2ToAlpha3, alpha3ToAlpha2 } from '@/lib/apple-connect/territories';
import { inAppBaseTerritory } from '@/lib/base-territory';
import { findClosestTierForCurrency, getPriceTiersForCurrency } from '@/lib/apple-connect/price-tier-data';
import { getCurrencySymbol as sharedGetCurrencySymbol } from '@/lib/utils/currency';
import { useAppleAppPrice } from '@/hooks/use-apple-app-price';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import {
  calculateBulkPrices,
  calculatePriceChange,
  formatPriceChange,
  type PricingStrategy,
  type RoundingMode,
  type DynamicPPPData,
  type DynamicExchangeRates,
  pppFillMultiplier,
  moneyToDecimal,
} from '@/lib/pricing';
import { useUpdateProductPrices } from '@/hooks/use-products';
import { apiFetch } from '@/lib/web/client';
import { useRegionCurrencies } from '@/hooks/use-region-currencies';
import { useAppleInAppPurchaseStoreRates } from '@/hooks/use-apple-store-rates';
import { useStorePriceColumn } from '@/hooks/use-store-prices';
import { appleInAppStorePricesPath, playStorePricesPath, storeAnchor, storePriceCell } from '@/components/pricing/store-price-column';
import { useAuthStore } from '@/store/auth-store';
import { RegionCurrencyBadge, RegionCurrencyNotice } from '@/components/pricing/region-currency-notice';
import { billingCurrencies, describeStoredCurrencyChange, storedCurrencyChanges, unpricedCurrencyChanges } from '@/components/pricing/region-currency';

// Re-exported from shared util for backwards compatibility within this module.
const getCurrencySymbol = sharedGetCurrencySymbol;

// Helper to convert Apple price to Money format
function appleToMoney(applePrice: { customerPrice: string; currency: string }): Money {
  // Use parseMoney to correctly split decimal strings (e.g. "2.99") into units/nanos
  return parseMoney(parseFloat(applePrice.customerPrice || '0'), applePrice.currency);
}

interface PPPApiResponse {
  success: boolean;
  data: DynamicPPPData;
  metadata: {
    freshness?: FreshnessEntry[];
    baseYear: number | null;
    fetchedAt: string;
    worldBankRegions: number;
    pppSources?: PppSourceInfo[];
    householdPpp?: HouseholdPppInfo;
    totalRegions: number;
    fallback?: boolean;
    error?: string;
  };
}

interface ExchangeRatesApiResponse {
  success: boolean;
  noApiKey?: boolean;
  error?: string;
  data: {
    base: string;
    rates: Record<string, number>;
    timestamp: number;
    fetchedAt: string;
  };
  metadata: {
    currencyCount: number;
    cacheAge: number;
  };
}

type ProductWithApple = { _appleProduct?: { baseTerritory?: string } };

interface CalculatedPriceWithTier {
  tierId?: string;
  tierPrice?: number;
  tierDifference?: number;
}

interface BulkPricingModalProps {
  product: InAppProduct;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onSave?: (prices: Record<string, Money>) => Promise<{ skipped?: string[]; updated?: number }>;
}

export function BulkPricingModal({
  product,
  open,
  onOpenChange,
  onSave,
}: BulkPricingModalProps) {
  // Derive platform from the product itself, not from the auth store, so the
  // Google product modal never picks up Apple-only UI just because the auth
  // store still says 'apple' from a prior session.
  const isAppleProduct =
    '_appleProduct' in product &&
    (product as ProductWithApple)._appleProduct !== undefined;
  const platform: 'apple' | 'google' = isAppleProduct ? 'apple' : 'google';
  // Apple only: a Google product page must never ask for an App Store token
  // (without an App Store key that opens the Connect prompt)
  const { data: appPrice } = useAppleAppPrice(platform === 'apple');

  // Initial base region: the product's own price schedule base territory
  // (Apple) → the app's → 'USA' / 'US'. The base territory is per product.
  const productBaseTerritory = (product as ProductWithApple)._appleProduct?.baseTerritory;
  const initialBaseRegion = useMemo(() => {
    if (platform === 'apple') return inAppBaseTerritory(productBaseTerritory, appPrice?.baseTerritory);
    return 'US';
  }, [platform, appPrice?.baseTerritory, productBaseTerritory]);

  const [baseRegion, setBaseRegion] = useState<string>(initialBaseRegion);
  const custom = useCustomMultipliers();
  const [userTouchedRegion, setUserTouchedRegion] = useState(false);
  const [inputMode, setInputMode] = useState<'tier' | 'manual'>('tier');
  const [selectedTierId, setSelectedTierId] = useState<string | null>(null);

  // Once the app's base territory loads, seed with it only when the product
  // has none of its own and the user hasn't picked one.
  useEffect(() => {
    if (
      open &&
      platform === 'apple' &&
      !productBaseTerritory &&
      appPrice?.baseTerritory &&
      !userTouchedRegion
    ) {
      setBaseRegion(appPrice.baseTerritory);
    }
  }, [open, platform, productBaseTerritory, appPrice?.baseTerritory, userTouchedRegion]);

  // Google Play: each region's billing currency now (live, shared with the
  // product page). A region Play moved to a new currency (AR: ARS -> USD) is
  // flagged and priced in the new one, never the stored price's.
  const regionCurrenciesQuery = useRegionCurrencies(platform === 'google');
  const regionCurrencies = regionCurrenciesQuery.data;
  const liveCurrencies = regionCurrencies?.currencies;
  const googleLive = platform === 'google' ? liveCurrencies : undefined;
  // Play's own USD conversion: the rate for a currency the live exchange rates lack, before the fallback table (PRI-197)
  const googleUsdRates = platform === 'google' ? regionCurrencies?.usdRates : undefined;

  // Currency derived from selected base region: Apple's territory table; on
  // Google Play the region's live billing currency, else the region table's.
  const baseCurrency = useMemo(() => {
    if (platform === 'apple') {
      return getTerritoryByAlpha3(baseRegion)?.currency || 'USD';
    }
    return googleLive?.[baseRegion] || GOOGLE_PLAY_REGIONS.find((r) => r.code === baseRegion)?.currency || 'USD';
  }, [platform, baseRegion, googleLive]);

  // Available USD tiers for Apple tier mode (Phase 1: USD only).
  const availableTiers = useMemo(() => {
    if (platform !== 'apple') return [];
    return getPriceTiersForCurrency(baseCurrency);
  }, [platform, baseCurrency]);

  // Initial price for selected base region (for prefill).
  const priceForBaseRegion = useCallback((): number | null => {
    if (!product.prices) return null;
    if (platform === 'apple') {
      const ap = product.prices[baseRegion] as unknown as AppleProductPrice | undefined;
      if (ap?.customerPrice) return parseFloat(ap.customerPrice);
      // Fallback: try alpha-2/alpha-3 conversion if region key shape mismatches.
      const altKey = baseRegion.length === 3
        ? Object.keys(product.prices).find(k => alpha2ToAlpha3(k) === baseRegion)
        : undefined;
      if (altKey) {
        const fallback = product.prices[altKey] as unknown as AppleProductPrice | undefined;
        if (fallback?.customerPrice) return parseFloat(fallback.customerPrice);
      }
      return null;
    }
    // Only a price in the base currency: a stored price in another one (JPY,
    // or ARS for a region Play now bills in USD) would be read as baseCurrency
    const m = product.prices[baseRegion] as Money | undefined;
    return m && m.currencyCode === baseCurrency ? moneyToNumber(m) : null;
  }, [product.prices, baseRegion, platform, baseCurrency]);

  const [basePrice, setBasePrice] = useState<string>(() => {
    const initial = product.defaultPrice ? moneyToNumber(product.defaultPrice) : null;
    return initial !== null ? initial.toString() : '';
  });

  // When base region changes, prefill base price from product.prices[baseRegion].
  useEffect(() => {
    const seeded = priceForBaseRegion();
    if (seeded !== null) {
      setBasePrice(seeded.toString());
    } else {
      setBasePrice('');
    }
  }, [baseRegion, priceForBaseRegion]);

  const [strategy, setStrategy] = useState<PricingStrategy>('ppp');
  const [rounding, setRounding] = useState<RoundingMode>(
    platform === 'apple' ? 'nearest-tier' : 'nearest-99'
  );
  // Opt-in, per run (PRI-265): include local tax so proceeds match
  const [includeLocalTax, setIncludeLocalTax] = useState(false);
  const [selectedRegions, setSelectedRegions] = useState<Set<string>>(new Set());

  // PPP data from World Bank API
  const [pppData, setPppData] = useState<DynamicPPPData | null>(null);
  const [pppMetadata, setPppMetadata] = useState<PPPApiResponse['metadata'] | null>(null);
  const [pppLoading, setPppLoading] = useState(false);
  const [pppFetched, setPppFetched] = useState(false);

  // Exchange rates from Open Exchange Rates API
  const [exchangeRates, setExchangeRates] = useState<DynamicExchangeRates | null>(null);
  const [exchangeRatesLoading, setExchangeRatesLoading] = useState(false);
  const [exchangeRatesFetched, setExchangeRatesFetched] = useState(false);

  const updateMutation = useUpdateProductPrices(platform);
  const [isApplying, setIsApplying] = useState(false);
  const [showConfirmDialog, setShowConfirmDialog] = useState(false);
  const [hasInitializedSelection, setHasInitializedSelection] = useState(false);
  const [updateSummary, setUpdateSummary] = useState<{
    changing: Array<{ name: string; old: string; new: string; regionCode: string; isRequired: boolean ; oldAmount: number | null; newAmount: number }>;
    staying: Array<{ name: string; price: string; regionCode: string }>;
    /** Exactly what Apply sends, frozen when the review opened */
    snapshot: ReviewSnapshot<Money>;
  } | null>(null);
  const [sortConfig, setSortConfig] = useState<{
    key: string;
    direction: 'asc' | 'desc' | null;
  }>({ key: 'name', direction: 'asc' });

  const basePriceNum = parseFloat(basePrice) || 0;

  // Normalize prices to Money format (handles both Google and Apple)
  // Must be calculated before allRegions so we can include territories with existing pricing
  const normalizedPrices = useMemo(() => {
    const prices: Record<string, Money> = {};
    if (product.prices) {
      Object.entries(product.prices).forEach(([code, price]) => {
        if (platform === 'apple') {
          // Apple prices have customerPrice and currency fields
          const applePrice = price as unknown as AppleProductPrice;
          if (applePrice.customerPrice) {
            prices[code] = appleToMoney(applePrice);
          }
        } else {
          // Google prices are already Money format
          prices[code] = price as Money;
        }
      });
    }
    return prices;
  }, [product.prices, platform]);

  // Get the appropriate regions list based on platform
  // For Apple, include both supported territories AND territories with existing pricing
  const allRegions = useMemo(() => {
    if (platform === 'apple') {
      const supportedTerritories = getSupportedAppleTerritories();
      const supportedCodes = new Set(supportedTerritories.map(t => t.alpha3));

      // Start with supported territories, using actual currency from prices when available
      const regions = supportedTerritories.map((t) => ({
        code: t.alpha3,
        name: t.name,
        currency: normalizedPrices[t.alpha3]?.currencyCode || t.currency,
      }));

      // Add territories that have existing pricing but aren't in our supported list
      for (const [code, price] of Object.entries(normalizedPrices)) {
        if (!supportedCodes.has(code)) {
          const territory = getTerritoryByAlpha3(code);
          regions.push({
            code,
            name: territory?.name || code,
            currency: price.currencyCode,
          });
        }
      }

      // Sort by country name for consistent display
      return regions.sort((a, b) => a.name.localeCompare(b.name));
    }
    // Sort Google Play regions by country name too
    return [...GOOGLE_PLAY_REGIONS].sort((a, b) => a.name.localeCompare(b.name));
  }, [platform, normalizedPrices]);


  const fetchPPPData = async (forceRefresh = false) => {
    setPppLoading(true);
    try {
      const url = forceRefresh ? '/api/ppp?refresh=true' : '/api/ppp';
      const response = await apiFetch(url);
      const data: PPPApiResponse = await response.json();

      if (data.success) {
        setPppData(data.data);
        setPppMetadata(data.metadata);
      }
    } catch (error) {
      console.error('Failed to fetch PPP data:', error);
      toast.error('Failed to fetch PPP data, using static values');
    } finally {
      setPppLoading(false);
      setPppFetched(true);
    }
  };

  const fetchExchangeRates = async () => {
    setExchangeRatesLoading(true);
    try {
      const response = await apiFetch('/api/exchange-rates');
      const data: ExchangeRatesApiResponse = await response.json();

      if (data.success) {
        setExchangeRates({
          base: data.data.base,
          rates: data.data.rates,
          fetchedAt: data.data.fetchedAt,
        });
      } else if (data.noApiKey) {
        toast.info('This server has no live exchange rates: prices use the built-in snapshot of rates.');
      }
    } catch (error) {
      console.error('Failed to fetch exchange rates:', error);
      // Don't show error toast - we'll fall back to static rates
    } finally {
      setExchangeRatesLoading(false);
      setExchangeRatesFetched(true);
    }
  };

  // Fetch PPP data and exchange rates when modal opens
  // Only depend on `open` to prevent infinite retry loops on fetch failure
  useEffect(() => {
    if (open && !pppFetched && !pppLoading) {
      fetchPPPData();
    }
    if (open && !exchangeRatesFetched && !exchangeRatesLoading) {
      fetchExchangeRates();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  // Get regions to apply pricing to
  const targetRegions = useMemo(() => {
    // We calculate preview for ALL available regions so user can pick from the table
    return allRegions.map((r) => r.code);
  }, [allRegions]);

  const currencyChanges = useMemo(() => storedCurrencyChanges(normalizedPrices, googleLive), [normalizedPrices, googleLive]);
  const changedTo = useMemo(() => new Map(currencyChanges.map((c) => [c.region, c.to])), [currencyChanges]);

  // The currency each region is priced in: Play's live one (Google), else the
  // stored price's (the strategy's table for regions without either)
  const actualCurrencies = useMemo(() => billingCurrencies(normalizedPrices, googleLive), [normalizedPrices, googleLive]);

  // App Store: a currency without a live exchange rate is priced at Apple's own conversion (the in-app
  // purchase's price equalizations), else the built-in fallback rates, with a warning on the row (PRI-213).
  // Read only when some region's currency needs it.
  const needsAppleStoreRates = useMemo(
    () =>
      platform === 'apple' &&
      open &&
      exchangeRatesFetched &&
      [...allRegions.map((r) => r.currency), baseCurrency].some((c) => c !== 'USD' && !(exchangeRates?.rates[c] && exchangeRates.rates[c] > 0)),
    [platform, open, exchangeRatesFetched, allRegions, baseCurrency, exchangeRates]
  );
  // The same read carries the App Store's tax factors: read it too when local tax is included
  const appleStoreRatesQuery = useAppleInAppPurchaseStoreRates(product.sku, needsAppleStoreRates || (platform === 'apple' && open && includeLocalTax));
  const appleStoreRates = appleStoreRatesQuery.data;
  const storeRateOptions = useMemo(
    () =>
      platform === 'apple'
        ? appleStoreRates
          ? { store: appleStoreRates }
          : {}
        : googleUsdRates
          ? { store: { store: 'google-play' as const, regions: googleUsdRates } }
          : {},
    [platform, appleStoreRates, googleUsdRates]
  );
  // Include local tax (PRI-265): the store's own tax factors, relative to the base region
  const localTaxStore = platform === 'apple' ? ('app-store' as const) : ('google-play' as const);
  const localTax = useMemo(
    () =>
      withLocalTax(storeRateOptions, {
        include: includeLocalTax,
        read: platform === 'apple' ? appleStoreRates : regionCurrencies ? { store: 'google-play', taxFactors: regionCurrencies.taxFactors } : undefined,
        store: localTaxStore,
        baseRegion,
        loading: Boolean(platform === 'apple' ? appleStoreRatesQuery.isLoading : regionCurrenciesQuery.isLoading),
      }),
    [storeRateOptions, includeLocalTax, platform, appleStoreRates, regionCurrencies, localTaxStore, baseRegion, appleStoreRatesQuery.isLoading, regionCurrenciesQuery.isLoading]
  );
  const rateOptions = localTax.rateOptions;


  // Custom strategy: the table's multipliers, plus each territory it leaves out filled with its PPP multiplier
  const customPrices = useMemo(
    () =>
      strategy === 'custom'
        ? customPricing(custom.table, baseRegion, targetRegions, (code) =>
            pppFillMultiplier(code, baseRegion, pppData ?? undefined, actualCurrencies, exchangeRates ?? undefined, baseCurrency, rateOptions)
          )
        : undefined,
    [strategy, custom.table, baseRegion, targetRegions, pppData, actualCurrencies, exchangeRates, baseCurrency, rateOptions]
  );
  // Calculate preview prices using the user-selected base region + currency.
  const previewPrices = useMemo(() => {
    if (basePriceNum < 0) return [];

    const calculatedPrices = calculateBulkPrices(
      basePriceNum,
      customPrices ? customPrices.regions : targetRegions,
      strategy,
      rounding,
      customPrices?.relative, // customMultipliers
      pppData ?? undefined, // dynamicPPPData
      actualCurrencies, // Use actual currencies from Google Play
      exchangeRates ?? undefined, // Dynamic exchange rates from API
      baseCurrency,
      baseRegion,
      platform === 'apple' ? getPriceTiersForCurrency : undefined,
      rateOptions
    );

    // For Apple, match each calculated price to the closest available tier
    const finalPrices = platform === 'apple' ? calculatedPrices.map(calculated => {
      // Regions without an exchange rate have no price to map to a tier
      if (calculated.error) return calculated;
      const closestTier= findClosestTierForCurrency(calculated.rawPrice, calculated.currencyCode);
      if (closestTier) {
        return {
          ...calculated,
          // Override the display price with the actual Apple tier price, correctly parsed into units/nanos
          price: parseMoney(closestTier.price, calculated.currencyCode),
          tierPrice: closestTier.price,
          tierId: closestTier.tier,
          tierDifference: ((closestTier.price - calculated.rawPrice) / calculated.rawPrice) * 100
        };
      }
      return calculated;
    }) : calculatedPrices;

    return finalPrices;
  }, [customPrices, basePriceNum, targetRegions, strategy, rounding, pppData, actualCurrencies, exchangeRates, platform, baseCurrency, baseRegion, rateOptions]);

  // Get current price for a region
  // Google Play: a price below the region's published minimum is raised to it (the review shows, and Apply sends, the raised price)
  const sendablePrices = (prices: Record<string, Money>) => (platform === 'google' ? raiseToPlayMinimum(prices) : { prices, raised: [] });

  const getCurrentPrice = useCallback((regionCode: string): Money | null => {
    return normalizedPrices[regionCode] || null;
  }, [normalizedPrices]);

  // "Store price" column of the review (PRI-267): read only once switched on.
  // App Store: equalizations of the schedule base territory's current point;
  // Google Play: Play's conversion of the base region's current price.
  const storeApp = useAuthStore((state) => (platform === 'apple' ? state.bundleId : state.packageName));
  const storePrices = useStorePriceColumn(
    platform === 'apple' ? appleInAppStorePricesPath(product.sku, alpha3ToAlpha2(baseRegion)) : playStorePricesPath(baseRegion, getCurrentPrice(baseRegion)),
    storeApp,
    platform === 'apple' ? 'App Store' : 'Google Play',
    `${baseRegion} has no current price to convert`,
    platform === 'apple' ? storeAnchor(alpha3ToAlpha2(baseRegion), getCurrentPrice(baseRegion)) : null
  );
  const storeCell = (regionCode: string, price: Money | undefined) => {
    const territory = platform === 'apple' ? alpha3ToAlpha2(regionCode) ?? regionCode : regionCode;
    let amount: string | null = null;
    try {
      amount = price ? moneyToDecimal(price.units, price.nanos) : null;
    } catch {
      amount = null;
    }
    return storePriceCell(storePrices.table, territory, { currency: price?.currencyCode ?? '', amount });
  };

  const sortedPreviewPrices = useMemo(() => {
    const items = [...previewPrices].map(item => {
      const region = allRegions.find(r => r.code === item.regionCode);
      const currentPrice = getCurrentPrice(item.regionCode);
      const currentPriceNum = currentPrice ? moneyToNumber(currentPrice) : 0;
      const targetPriceNum = moneyToNumber(item.price);
      const change = calculatePriceChange(currentPriceNum, targetPriceNum);
      
      return {
        ...item,
        countryName: region?.name || item.regionCode,
        currentPriceNum,
        change,
        newPriceNum: targetPriceNum,
      };
    });

    if (sortConfig.key && sortConfig.direction) {
      items.sort((a, b) => {
        let aValue: string | number;
        let bValue: string | number;

        switch (sortConfig.key) {
          case 'region':
            aValue = a.regionCode;
            bValue = b.regionCode;
            break;
          case 'name':
            aValue = a.countryName;
            bValue = b.countryName;
            break;
          case 'currency':
            aValue = a.currencyCode;
            bValue = b.currencyCode;
            break;
          case 'multiplier':
            aValue = a.multiplier;
            bValue = b.multiplier;
            break;
          case 'current':
            aValue = a.currentPriceNum;
            bValue = b.currentPriceNum;
            break;
          case 'new':
            aValue = a.newPriceNum;
            bValue = b.newPriceNum;
            break;
          case 'change':
            aValue = a.change;
            bValue = b.change;
            break;
          case 'tier':
            aValue = (a as { tierId?: string }).tierId || '';
            bValue = (b as { tierId?: string }).tierId || '';
            break;
          default:
            return 0;
        }

        if (aValue < bValue) {
          return sortConfig.direction === 'asc' ? -1 : 1;
        }
        if (aValue > bValue) {
          return sortConfig.direction === 'asc' ? 1 : -1;
        }
        return 0;
      });
    }

    return items;
  }, [previewPrices, sortConfig, allRegions, getCurrentPrice]);

  // Auto-select regions where the target price deviates from current price
  useEffect(() => {
    // Only run if modal is open, we haven't initialized yet, and data fetching is COMPLETE
    // This prevents initializing selection with stale/default prices before PPP data loads
    const isFetchingComplete = pppFetched && exchangeRatesFetched;
    
    if (open && !hasInitializedSelection && previewPrices.length > 0 && isFetchingComplete) {
      // Safety check: ensure previewPrices first item matches a region we expect for this product
      const firstPreview = previewPrices[0];
      const belongsToCurrentProduct = allRegions.some(r => r.code === firstPreview.regionCode);
      
      if (!belongsToCurrentProduct) return;

      const appleBaseRegion = platform === 'apple' ? baseRegion : null;

      const newSelected = new Set<string>();
      
      previewPrices.forEach((calculated) => {
        // Never pre-select a region whose price couldn't be calculated
        if (calculated.error) return;
        const current = getCurrentPrice(calculated.regionCode);
        const target = calculated.price;
        const isRequired = calculated.regionCode === appleBaseRegion;

        const currentNum = current ? moneyToNumber(current) : 0;
        const targetNum = moneyToNumber(target);
        
        // Calculate the same change percentage as the "Change" column
        const change = calculatePriceChange(currentNum, targetNum);
        
        // MATCH UI DISPLAY: Only pre-select if rounded change is non-zero
        // Using abs() >= 0.5 to match toFixed(0) rounding behavior seen in the table
        const isDifferent = !current || Math.abs(change) >= 0.5;

        if (isDifferent || isRequired) {
          newSelected.add(calculated.regionCode);
        }
      });

      setSelectedRegions(newSelected);
      setHasInitializedSelection(true);
    }
  }, [open, previewPrices, hasInitializedSelection, platform, product, allRegions, pppFetched, exchangeRatesFetched, getCurrentPrice, baseRegion]);

  // Handle region selection
  const toggleRegion = (regionCode: string) => {
    const newSelected = new Set(selectedRegions);
    if (newSelected.has(regionCode)) {
      newSelected.delete(regionCode);
    } else {
      newSelected.add(regionCode);
    }
    setSelectedRegions(newSelected);
  };

  // Select/deselect all regions
  const toggleAllRegions = () => {
    if (selectedRegions.size === allRegions.length) {
      setSelectedRegions(new Set());
    } else {
      setSelectedRegions(new Set(allRegions.map((r) => r.code)));
    }
  };

  // Handle sorting
  const requestSort = (key: string) => {
    let direction: 'asc' | 'desc' | null = 'asc';
    if (sortConfig.key === key && sortConfig.direction === 'asc') {
      direction = 'desc';
    } else if (sortConfig.key === key && sortConfig.direction === 'desc') {
      direction = null;
    }
    setSortConfig({ key, direction });
  };

  const getSortIcon = (key: string) => {
    if (sortConfig.key !== key || !sortConfig.direction) {
      return <ArrowUpDown className="ml-2 h-3 w-3" />;
    }
    return sortConfig.direction === 'asc' ? (
      <ChevronUp className="ml-2 h-3 w-3" />
    ) : (
      <ChevronDown className="ml-2 h-3 w-3" />
    );
  };

  // Apply bulk pricing
  const handleApplyClick = () => {
    if (selectedRegions.size === 0) {
      toast.error('Please select at least one region');
      return;
    }

    if (previewPrices.length === 0) {
      toast.error('Please enter a valid base price');
      return;
    }

    const changing: Array<{
      name: string;
      regionCode: string;
      old: string;
      new: string;
      isRequired: boolean;
      oldAmount: number | null;
      newAmount: number;
    }> = [];
    const staying: Array<{
      name: string;
      regionCode: string;
      price: string;
    }> = [];

    const appleBaseRegion = platform === 'apple' ? baseRegion : null;

    // Regions whose price couldn't be calculated are never applied
    const flagged = previewPrices.filter(
      (p) => p.error && (selectedRegions.has(p.regionCode) || p.regionCode === appleBaseRegion)
    );
    if (appleBaseRegion && flagged.some((p) => p.regionCode === appleBaseRegion)) {
      toast.error(`Cannot update: no exchange rate for base region ${appleBaseRegion}`);
      return;
    }
    if (flagged.length > 0) {
      toast.warning(
        `${flagged.length} region${flagged.length !== 1 ? 's' : ''} will be skipped: no exchange rate`,
        { description: flagged.map((p) => p.regionCode).join(', ') }
      );
    }

    // Google Play: a price below the region's published minimum is raised to it
    const { prices: sendable, raised } = sendablePrices(selectedRegionPrices(previewPrices, selectedRegions, appleBaseRegion));
    if (raised.length > 0) {
      toast.warning(
        `${raised.length} region${raised.length !== 1 ? 's' : ''} raised to Google Play's minimum price`,
        { description: raised.map((r) => r.message).join('; ') }
      );
    }

    // The review lists, and Apply sends, exactly this snapshot
    const snapshot = takeReviewSnapshot(sendable);

    // Google Play refuses the whole update while a region it moved to a new
    // currency keeps its old currency's price
    const unpriced = unpricedCurrencyChanges(currencyChanges, snapshot.prices);
    if (unpriced.length > 0) {
      toast.error(`Select ${unpriced.map((c) => c.region).join(', ')}: Google Play refuses this update until ${unpriced.length === 1 ? 'it has' : 'each has'} a price in the new currency`, {
        description: unpriced.map(describeStoredCurrencyChange).join('; '),
      });
      return;
    }

    allRegions.forEach(region => {
      const currentPrice = getCurrentPrice(region.code);
      const newPrice = snapshot.prices[region.code];
      const isRequired = region.code === appleBaseRegion;

      if (newPrice) {
        changing.push({
          name: region.name,
          regionCode: region.code,
          old: currentPrice ? formatMoney(currentPrice) : 'None',
          new: formatMoney(newPrice),
          isRequired,
          // No percentage across currencies (ARS 9999 -> USD 4.99)
          oldAmount: currentPrice && currentPrice.currencyCode === newPrice.currencyCode ? moneyToNumber(currentPrice) : null,
          newAmount: moneyToNumber(newPrice),
        });
      } else {
        staying.push({
          name: region.name,
          regionCode: region.code,
          price: currentPrice ? formatMoney(currentPrice) : 'None'
        });
      }
    });

    setUpdateSummary({ changing, staying, snapshot });
    setShowConfirmDialog(true);
  };

  // A PPP or exchange-rate fetch can land while the review is open: if the
  // live preview no longer matches the snapshot, the review is stale
  const reviewStale =
    showConfirmDialog &&
    isReviewStale(updateSummary?.snapshot ?? null, sendablePrices(selectedRegionPrices(previewPrices, selectedRegions, platform === 'apple' ? baseRegion : null)).prices);

  const executeApply = async () => {
    if (!updateSummary || reviewStale) {
      toast.error(STALE_REVIEW_MESSAGE);
      return;
    }
    // Only what the review showed, never the live preview
    const prices: Record<string, Money> = { ...updateSummary.snapshot.prices };

    if (Object.keys(prices).length === 0) {
      toast.error('No prices selected to update');
      return;
    }

    setIsApplying(true);
    setShowConfirmDialog(false);
    try {
      const result = onSave
        ? await onSave(prices)
        : await updateMutation.mutateAsync({
            sku: product.sku,
            prices,
          });

      // Check for skipped territories (partial update)
      const skipped = result?.skipped as string[] | undefined;
      const updated = result?.updated as number | undefined;

      if (skipped && skipped.length > 0) {
        toast.warning(
          `${skipped.length} territories could not be updated`,
          {
            description: skipped.length <= 3
              ? skipped.join(', ')
              : `${skipped.slice(0, 3).join(', ')} and ${skipped.length - 3} more`,
            duration: 5000,
          }
        );
      }

      const successCount = updated ?? Object.keys(prices).length;
      toast.success(`Updated prices for ${successCount} regions`);
      onOpenChange(false);
    } catch (error) {
      toast.error(
        error instanceof Error ? error.message : 'Failed to update prices'
      );
    } finally {
      setIsApplying(false);
    }
  };

  // Reset form when modal opens
  const handleOpenChange = (newOpen: boolean) => {
    if (newOpen) {
      // Initialize base price from the product's current default price
      // Use moneyToNumber to handle both units and nanos (cents)
      const initialPrice = product.defaultPrice 
        ? moneyToNumber(product.defaultPrice).toString() 
        : '';
      
      console.log(`[Bulk Edit Modal] Opening. Product SKU: ${product.sku}, Default Price: ${product.defaultPrice?.units} ${product.defaultPrice?.currencyCode}, Initialized basePrice to: ${initialPrice}`);
      
      // Force the state update immediately
      setBasePrice(initialPrice);
      setStrategy('ppp');
      setRounding(platform === 'apple' ? 'nearest-tier' : 'nearest-99');
      setIncludeLocalTax(false);
      setHasInitializedSelection(false);
      // Selected regions will be initialized by the useEffect once previewPrices is calculated
      // PPP data will be fetched by the useEffect
    }
    onOpenChange(newOpen);
  };

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent className="sm:max-w-6xl max-h-[90vh] flex flex-col overflow-hidden">
        <DialogHeader className="flex-shrink-0">
          <DialogTitle className="flex items-center gap-2">
            <Calculator className="h-5 w-5" />
            Bulk Edit Regional Prices
          </DialogTitle>
          <DialogDescription>
            Set a base price and automatically calculate regional prices
            using a pricing strategy.
          </DialogDescription>
        </DialogHeader>

        <ScrollArea className="flex-1 min-h-0 pr-4">
        <div className="space-y-6 py-4">
          {/* Base Region + Price */}
          <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
            {/* Base Region picker */}
            <div className="space-y-2">
              <Label htmlFor="base-region">Base Country / Region</Label>
              <Select
                value={baseRegion}
                onValueChange={(v) => {
                  setBaseRegion(v);
                  setUserTouchedRegion(true);
                  setSelectedTierId(null);
                }}
              >
                <SelectTrigger id="base-region">
                  <SelectValue placeholder="Select region" />
                </SelectTrigger>
                <SelectContent>
                  {platform === 'apple'
                    ? getSupportedAppleTerritories().map((t) => (
                        <SelectItem key={t.alpha3} value={t.alpha3}>
                          {t.alpha3} — {t.name} ({t.currency})
                        </SelectItem>
                      ))
                    : GOOGLE_PLAY_REGIONS.map((r) => (
                        <SelectItem key={r.code} value={r.code}>
                          {r.code} — {r.name}
                        </SelectItem>
                      ))}
                </SelectContent>
              </Select>
            </div>

            {/* Apple-only Input mode toggle */}
            {platform === 'apple' && (
              <div className="space-y-2">
                <Label>Input Mode</Label>
                <div className="flex gap-4 pt-2">
                  <label className="flex items-center gap-2 cursor-pointer">
                    <input
                      type="radio"
                      name="input-mode"
                      value="tier"
                      checked={inputMode === 'tier'}
                      onChange={() => setInputMode('tier')}
                      disabled={availableTiers.length === 0}
                    />
                    <span className={`text-sm ${availableTiers.length === 0 ? 'text-muted-foreground' : ''}`}>
                      Select Tier {availableTiers.length === 0 && `(no ${baseCurrency} tiers)`}
                    </span>
                  </label>
                  <label className="flex items-center gap-2 cursor-pointer">
                    <input
                      type="radio"
                      name="input-mode"
                      value="manual"
                      checked={inputMode === 'manual' || availableTiers.length === 0}
                      onChange={() => setInputMode('manual')}
                    />
                    <span className="text-sm">Enter Price</span>
                  </label>
                </div>
              </div>
            )}

            {/* Base Price input or Tier picker */}
            <div className="space-y-2">
              <Label htmlFor="base-price">
                Base Price ({baseCurrency} — {baseRegion})
              </Label>
              {platform === 'apple' && inputMode === 'tier' && availableTiers.length > 0 ? (
                <Select
                  value={selectedTierId ?? ''}
                  onValueChange={(v) => {
                    setSelectedTierId(v);
                    const tier = availableTiers.find((t) => t.tier === v);
                    if (tier) setBasePrice(tier.price.toString());
                  }}
                >
                  <SelectTrigger id="base-price">
                    <SelectValue placeholder="Select tier" />
                  </SelectTrigger>
                  <SelectContent>
                    {availableTiers.map((t) => (
                      <SelectItem key={t.tier} value={t.tier}>
                        Tier {t.tier} — {getCurrencySymbol(baseCurrency)}{t.price.toFixed(2)}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              ) : (
                <div className="relative">
                  <span className="absolute left-3 top-1/2 -translate-y-1/2 text-sm text-muted-foreground">
                    {getCurrencySymbol(baseCurrency)}
                  </span>
                  <Input
                    id="base-price"
                    type="number"
                    step="0.01"
                    min="0"
                    placeholder="4.99"
                    value={basePrice}
                    onChange={(e) => setBasePrice(e.target.value)}
                    className="pl-9"
                  />
                </div>
              )}
            </div>
          </div>

          {/* Pricing Strategy */}
          <div className="space-y-3">
            <div className="flex items-center justify-between">
              <Label>Pricing Strategy</Label>
              {(pppLoading || exchangeRatesLoading) && (
                <RefreshCw className="h-3 w-3 animate-spin text-muted-foreground" />
              )}
            </div>
            <TooltipProvider delayDuration={200}>
              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2">
                <Tooltip>
                  <TooltipTrigger asChild>
                    <label className="flex items-center gap-2 p-3 rounded-lg border cursor-pointer hover:bg-muted/50 transition-colors has-[:checked]:border-primary has-[:checked]:bg-primary/5">
                      <input
                        type="radio"
                        name="strategy"
                        value="direct"
                        checked={strategy === 'direct'}
                        onChange={() => setStrategy('direct')}
                        className="sr-only"
                      />
                      <Globe className="h-4 w-4 shrink-0" />
                      <span className="text-sm font-medium truncate">Direct</span>
                    </label>
                  </TooltipTrigger>
                  <TooltipContent side="bottom" className="max-w-xs">
                    <p className="font-medium">Direct Conversion</p>
                    <p className="text-xs text-muted-foreground">
                      Same USD value in all regions (converted to local currency)
                    </p>
                  </TooltipContent>
                </Tooltip>

                <Tooltip>
                  <TooltipTrigger asChild>
                    <label className="flex items-center gap-2 p-3 rounded-lg border cursor-pointer hover:bg-muted/50 transition-colors has-[:checked]:border-primary has-[:checked]:bg-primary/5">
                      <input
                        type="radio"
                        name="strategy"
                        value="netflix"
                        checked={strategy === 'netflix'}
                        onChange={() => setStrategy('netflix')}
                        className="sr-only"
                      />
                      <Tv className="h-4 w-4 shrink-0" />
                      <span className="text-sm font-medium truncate">Netflix</span>
                    </label>
                  </TooltipTrigger>
                  <TooltipContent side="bottom" className="max-w-xs">
                    <p className="font-medium">Netflix Index</p>
                    <p className="text-xs text-muted-foreground">
                      Prices based on Netflix Standard ad-free subscription prices by country.
                    </p>
                    <p className="text-xs text-muted-foreground mt-1">
                      Data: tompec/netflix-prices (CC-BY-4.0)
                    </p>
                  </TooltipContent>
                </Tooltip>

                <Tooltip>
                  <TooltipTrigger asChild>
                    <label className="flex items-center gap-2 p-3 rounded-lg border cursor-pointer hover:bg-muted/50 transition-colors has-[:checked]:border-primary has-[:checked]:bg-primary/5">
                      <input
                        type="radio"
                        name="strategy"
                        value="ppp"
                        checked={strategy === 'ppp'}
                        onChange={() => setStrategy('ppp')}
                        className="sr-only"
                      />
                      <TrendingDown className="h-4 w-4 shrink-0" />
                      <span className="text-sm font-medium truncate">PPP (IMF / World Bank)</span>
                    </label>
                  </TooltipTrigger>
                  <TooltipContent side="bottom" className="max-w-xs">
                    <p className="font-medium">PPP-Adjusted (Recommended)</p>
                    <p className="text-xs text-muted-foreground">
                      Lower prices for lower-income regions based on purchasing power parity: IMF World Economic Outlook (current-year estimate), else World Bank, else the built-in index.
                      Figures are used as they are; a region whose figure looks off gets a warning, never a different price.
                    </p>
                    {pppSourceSummary(pppMetadata?.pppSources) && (
                      <p className="text-xs text-muted-foreground mt-1">
                        Data: {pppSourceSummary(pppMetadata?.pppSources)}
                      </p>
                    )}
                  </TooltipContent>
                </Tooltip>

                <HouseholdPppStrategyOption checked={strategy === 'ppp-household'} onSelect={() => setStrategy('ppp-household')} info={pppMetadata?.householdPpp} />

                <Tooltip>
                  <TooltipTrigger asChild>
                    <label className="flex items-center gap-2 p-3 rounded-lg border cursor-pointer hover:bg-muted/50 transition-colors has-[:checked]:border-primary has-[:checked]:bg-primary/5">
                      <input
                        type="radio"
                        name="strategy"
                        value="bigmac"
                        checked={strategy === 'bigmac'}
                        onChange={() => setStrategy('bigmac')}
                        className="sr-only"
                      />
                      <Hamburger className="h-4 w-4 shrink-0" />
                      <span className="text-sm font-medium truncate">Big Mac</span>
                    </label>
                  </TooltipTrigger>
                  <TooltipContent side="bottom" className="max-w-xs">
                    <p className="font-medium">Big Mac Index</p>
                    <p className="text-xs text-muted-foreground">
                      Prices based on The Economist&apos;s Big Mac Index - a real-world measure of purchasing power.
                    </p>
                    <p className="text-xs text-muted-foreground mt-1">
                      Data: The Economist (2025) &bull; 53 countries
                    </p>
                  </TooltipContent>
                </Tooltip>
                <CustomStrategyOption checked={strategy === 'custom'} onSelect={() => setStrategy('custom')} />
              </div>
            </TooltipProvider>
            {strategy === 'custom' && <CustomMultipliersInput custom={custom} baseRegion={baseRegion} pricing={customPrices} />}
            <LocalTaxOption id="include-local-tax" checked={includeLocalTax} onCheckedChange={setIncludeLocalTax} store={localTaxStore} state={localTax} />
            <ReferenceDataBadges entries={pppMetadata?.freshness} only={referenceDataFor(strategy, { pppFills: Object.keys(customPrices?.filled ?? {}).length > 0, appleTiers: platform === 'apple' })} />
          </div>

          {/* Rounding Options */}
          <div className="space-y-3">
            <Label>Price Rounding</Label>
            <div className="flex gap-4 flex-wrap">
              {platform === 'apple' && (
                <label className="flex items-center gap-2 cursor-pointer">
                  <input
                    type="radio"
                    name="rounding"
                    value="nearest-tier"
                    checked={rounding === 'nearest-tier'}
                    onChange={() => setRounding('nearest-tier')}
                  />
                  <span className="text-sm">Nearest tier</span>
                </label>
              )}
              <label className="flex items-center gap-2 cursor-pointer">
                <input
                  type="radio"
                  name="rounding"
                  value="nearest-99"
                  checked={rounding === 'nearest-99'}
                  onChange={() => setRounding('nearest-99')}
                />
                <span className="text-sm">Nearest .99</span>
              </label>
              <label className="flex items-center gap-2 cursor-pointer">
                <input
                  type="radio"
                  name="rounding"
                  value="round-up"
                  checked={rounding === 'round-up'}
                  onChange={() => setRounding('round-up')}
                />
                <span className="text-sm">Round up</span>
              </label>
              <label className="flex items-center gap-2 cursor-pointer">
                <input
                  type="radio"
                  name="rounding"
                  value="nearest-x9"
                  checked={rounding === 'nearest-x9'}
                  onChange={() => setRounding('nearest-x9')}
                />
                <span className="text-sm">Nearest .x9</span>
              </label>
              <label className="flex items-center gap-2 cursor-pointer">
                <input
                  type="radio"
                  name="rounding"
                  value="round-up-x9"
                  checked={rounding === 'round-up-x9'}
                  onChange={() => setRounding('round-up-x9')}
                />
                <span className="text-sm">Round up to .x9</span>
              </label>
              <label className="flex items-center gap-2 cursor-pointer">
                <input
                  type="radio"
                  name="rounding"
                  value="none"
                  checked={rounding === 'none'}
                  onChange={() => setRounding('none')}
                />
                <span className="text-sm">No Rounding</span>
              </label>
            </div>
            <p className="text-xs text-muted-foreground">
              {rounding === 'nearest-tier' && 'Snaps to the closest Apple tier price.'}
              {rounding === 'nearest-99' && 'Closest .99 ending by absolute distance.'}
              {rounding === 'round-up' && 'Always rounds up to the next .99 ending.'}
              {rounding === 'nearest-x9' && 'Closest price ending in 9 (4.23 to 4.19, 4.26 to 4.29).'}
              {rounding === 'round-up-x9' && 'Always rounds up to the next price ending in 9 (4.23 to 4.29).'}
              {rounding === 'none' && 'Use the calculated value as-is.'}
            </p>
          </div>

          {platform === 'google' && (
            <RegionCurrencyNotice prices={normalizedPrices} currencies={googleLive}>
              <p className="mt-2">
                The preview prices {currencyChanges.map((c) => c.region).join(', ')} in the new currency from the base price. Keep{' '}
                {currencyChanges.length === 1 ? 'it' : 'them'} selected: Google Play refuses this update while any is still in the old currency.
              </p>
            </RegionCurrencyNotice>
          )}

          {/* Preview Table */}
          <div className="space-y-2">
            <div className="flex items-center justify-between">
              <Label>Regions & Preview ({selectedRegions.size} selected)</Label>
              <div className="flex items-center gap-2">
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => setSelectedRegions(new Set())}
                  disabled={selectedRegions.size === 0}
                >
                  Deselect All
                </Button>
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => {
                    const next = new Set<string>();
                    const appleBaseRegion = platform === 'apple' ? baseRegion : null;
                    previewPrices.forEach((calculated) => {
                      if (calculated.error) return;
                      const current = getCurrentPrice(calculated.regionCode);
                      const currentNum = current ? moneyToNumber(current) : 0;
                      const targetNum = moneyToNumber(calculated.price);
                      const change = calculatePriceChange(currentNum, targetNum);
                      const isDifferent = !current || Math.abs(change) >= 0.5;
                      if (isDifferent || calculated.regionCode === appleBaseRegion) {
                        next.add(calculated.regionCode);
                      }
                    });
                    setSelectedRegions(next);
                  }}
                  disabled={previewPrices.length === 0}
                >
                  Select only modified
                </Button>
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => setSelectedRegions(new Set(allRegions.map(r => r.code)))}
                  disabled={selectedRegions.size === allRegions.length}
                >
                  Select All
                </Button>
              </div>
            </div>
            <div className="border rounded-lg">
              <ScrollArea className="h-[300px]">
                <TooltipProvider delayDuration={100}>
                <Table>
                  <TableHeader className="sticky top-0 bg-background z-10 shadow-sm">
                    <TableRow>
                      <TableHead className="w-12">
                        <Checkbox 
                          checked={selectedRegions.size === allRegions.length}
                          onCheckedChange={toggleAllRegions}
                          aria-label="Select all"
                        />
                      </TableHead>
                      <TableHead className="w-20 cursor-pointer hover:bg-muted/50 transition-colors" onClick={() => requestSort('region')}>
                        <div className="flex items-center">
                          Region {getSortIcon('region')}
                        </div>
                      </TableHead>
                      <TableHead className="cursor-pointer hover:bg-muted/50 transition-colors" onClick={() => requestSort('name')}>
                        <div className="flex items-center">
                          Country {getSortIcon('name')}
                        </div>
                      </TableHead>
                      <TableHead className="cursor-pointer hover:bg-muted/50 transition-colors" onClick={() => requestSort('currency')}>
                        <div className="flex items-center">
                          Currency {getSortIcon('currency')}
                        </div>
                      </TableHead>
                      <TableHead className="text-right cursor-pointer hover:bg-muted/50 transition-colors" onClick={() => requestSort('multiplier')}>
                        <div className="flex items-center justify-end">
                          Multiplier {getSortIcon('multiplier')}
                        </div>
                      </TableHead>
                      <TableHead className="text-right cursor-pointer hover:bg-muted/50 transition-colors" onClick={() => requestSort('current')}>
                        <div className="flex items-center justify-end">
                          Current {getSortIcon('current')}
                        </div>
                      </TableHead>
                      <TableHead className="text-right cursor-pointer hover:bg-muted/50 transition-colors" onClick={() => requestSort('new')}>
                        <div className="flex items-center justify-end">
                          New Price {getSortIcon('new')}
                        </div>
                      </TableHead>
                      {platform === 'apple' && (
                        <TableHead className="text-right cursor-pointer hover:bg-muted/50 transition-colors" onClick={() => requestSort('tier')}>
                          <div className="flex items-center justify-end">
                            Tier Match {getSortIcon('tier')}
                          </div>
                        </TableHead>
                      )}
                      <TableHead className="text-right cursor-pointer hover:bg-muted/50 transition-colors" onClick={() => requestSort('change')}>
                        <div className="flex items-center justify-end">
                          Change {getSortIcon('change')}
                        </div>
                      </TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {sortedPreviewPrices.map((calculated) => {
                      const currentPrice = getCurrentPrice(
                        calculated.regionCode
                      );
                      const isSelected = selectedRegions.has(calculated.regionCode);
                      const appleBaseRegion = platform === 'apple' ? baseRegion : null;
                      const isRequired = calculated.regionCode === appleBaseRegion;

                      return (
                        <TableRow 
                          key={calculated.regionCode}
                          className={!isSelected && !isRequired ? 'opacity-50' : ''}
                        >
                          <TableCell>
                            <Checkbox
                              checked={(isSelected || isRequired) && !calculated.error}
                              disabled={isRequired || !!calculated.error}
                              onCheckedChange={() => toggleRegion(calculated.regionCode)}
                              aria-label={`Select ${calculated.regionCode}`}
                            />
                          </TableCell>
                          <TableCell>
                            <Badge variant="outline">
                              {calculated.regionCode}
                            </Badge>
                            {changedTo.has(calculated.regionCode) && <RegionCurrencyBadge to={changedTo.get(calculated.regionCode)!} />}
                          </TableCell>
                          <TableCell className="text-sm">
                            <div className="flex flex-col">
                              {calculated.countryName}
                              {isRequired && (
                                <span className="text-[10px] text-change font-medium">Required Base</span>
                              )}
                            </div>
                          </TableCell>
                          <TableCell className="text-sm text-muted-foreground">
                            {calculated.currencyCode}
                          </TableCell>
                          <TableCell className="text-right text-sm">
                            <Tooltip>
                              <TooltipTrigger asChild>
                                <span className={
                                  calculated.multiplier < 1
                                    ? 'text-success-foreground cursor-help'
                                    : calculated.multiplier > 1
                                    ? 'text-change cursor-help'
                                    : 'text-muted-foreground cursor-help'
                                }>
                                  {calculated.multiplier.toFixed(2)}×
                                  <FilledMarker note={customPrices?.fillNote(calculated.regionCode)} />
                                </span>
                              </TooltipTrigger>
                              <TooltipContent side="top">
                                <p className="text-xs">
                                  {pppSourceLabel(calculated.multiplierSource, pppData?.[calculated.regionCode], strategy)}
                                  {calculated.multiplierSource === 'big-mac' && 'Big Mac Index'}
                                  {calculated.multiplierSource === 'netflix' && 'Netflix Price Index'}
                                  {calculated.multiplierSource === 'static' && 'Static fallback data'}
                                  {calculated.multiplierSource === 'custom' && (customPrices?.fillNote(calculated.regionCode) ?? 'Custom multiplier')}
                                  {calculated.multiplierSource === 'direct' && 'Direct conversion (1:1)'}
                                </p>
                                <p className="text-xs text-muted-foreground">
                                  Relative to {baseRegion}: {calculated.multiplier.toFixed(2)}×
                                </p>
                              </TooltipContent>
                            </Tooltip>
                          </TableCell>
                          <TableCell className="text-right text-sm text-muted-foreground">
                            {currentPrice
                              ? formatMoney(currentPrice)
                              : '-'}
                          </TableCell>
                          <TableCell className="text-right font-medium">
                            {calculated.error ? (
                              <Tooltip>
                                <TooltipTrigger asChild>
                                  <span className="inline-flex items-center gap-1 text-xs text-destructive cursor-help">
                                    <AlertTriangle className="h-3 w-3" />
                                    Needs a manual price
                                  </span>
                                </TooltipTrigger>
                                <TooltipContent side="top">
                                  <p className="text-xs">{calculated.errorMessage}. Bulk pricing leaves this region unchanged.</p>
                                </TooltipContent>
                              </Tooltip>
                            ) : (
                            <Tooltip>
                              <TooltipTrigger asChild>
                                <span className="cursor-help">
                                  {formatMoney(calculated.price)}
                                </span>
                              </TooltipTrigger>
                              <TooltipContent side="top" className="max-w-xs">
                                <p className="text-xs font-medium mb-1">
                                  {baseCurrency} → {calculated.currencyCode} Calculation
                                </p>
                                <div className="text-xs text-muted-foreground space-y-0.5">
                                  <p>1. Base price: {basePriceNum.toFixed(2)} {baseCurrency} ({baseRegion})</p>
                                  <p>2. Relative Adjustment: {calculated.multiplier.toFixed(2)}×</p>
                                  <p>3. Adjusted Price: {(basePriceNum * calculated.multiplier).toFixed(2)} {baseCurrency}</p>
                                  {baseCurrency !== calculated.currencyCode && (
                                    <p>4. Exchange Rate ({baseCurrency}→{calculated.currencyCode}): {(calculated.rawPrice / (basePriceNum * calculated.multiplier)).toFixed(4)}</p>
                                  )}
                                  <p>{baseCurrency !== calculated.currencyCode ? '5' : '4'}. Target Price: {calculated.rawPrice.toFixed(2)} {calculated.currencyCode}</p>
                                  {platform === 'apple' && (calculated as CalculatedPriceWithTier).tierId && (
                                    <p>{baseCurrency !== calculated.currencyCode ? '6' : '5'}. Apple Tier: Tier {(calculated as CalculatedPriceWithTier).tierId} ({formatMoney(calculated.price)})</p>
                                  )}
                                </div>
                              </TooltipContent>
                            </Tooltip>
                            )}
                            <RegionPriceWarnings warnings={[...priceWarnings(calculated), ...(platform === 'google' ? playPriceRangeWarnings(calculated) : [])]} />
                            {localTaxDetail(calculated) && <p className="mt-1 text-xs font-normal text-muted-foreground">{localTaxDetail(calculated)}</p>}
                          </TableCell>
                          {platform === 'apple' && (
                            <TableCell className="text-right text-xs">
                              <div className="flex flex-col items-end">
                                <span className="text-muted-foreground">
                                  {(calculated as CalculatedPriceWithTier).tierId ? `Tier ${(calculated as CalculatedPriceWithTier).tierId}` : 'No tier'}
                                </span>
                                {Math.abs((calculated as CalculatedPriceWithTier).tierDifference ?? 0) > 0.1 && (
                                  <span className={((calculated as CalculatedPriceWithTier).tierDifference ?? 0) > 0 ? "text-change" : "text-link"}>
                                    {(((calculated as CalculatedPriceWithTier).tierDifference ?? 0) > 0 ? "+" : "") + ((calculated as CalculatedPriceWithTier).tierDifference ?? 0).toFixed(1)}% vs ideal
                                  </span>
                                )}
                              </div>
                            </TableCell>
                          )}
                          <TableCell className="text-right">
                            {currentPrice && currentPrice.currencyCode !== calculated.currencyCode ? (
                              <span className="text-xs text-change">{currentPrice.currencyCode} → {calculated.currencyCode}</span>
                            ) : currentPrice ? (
                              <span
                                className={
                                  calculated.change > 0
                                    ? 'text-destructive'
                                    : calculated.change < 0
                                    ? 'text-success-foreground'
                                    : 'text-muted-foreground'
                                }
                              >
                                {formatPriceChange(calculated.change)}
                              </span>
                            ) : (
                              <span className="text-success-foreground">New</span>
                            )}
                          </TableCell>
                        </TableRow>
                      );
                    })}
                  </TableBody>
                </Table>
                </TooltipProvider>
              </ScrollArea>
            </div>
          </div>
        </div>
        </ScrollArea>

        <DialogFooter className="flex-shrink-0 border-t pt-4 gap-2 sm:gap-2">
          <Button variant="outline" onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          <Button
            onClick={handleApplyClick}
            disabled={previewPrices.length === 0 || isApplying || localTax.pending}
          >
            {isApplying ? (
              <>
                <Loader2 className="h-4 w-4 animate-spin" />
                Applying prices...
              </>
            ) : (
              `Apply to ${selectedRegions.size} Regions`
            )}
          </Button>
        </DialogFooter>

        {/* Review step (Atlas ReviewDialog) */}
        <ReviewDialog
          open={showConfirmDialog}
          onOpenChange={setShowConfirmDialog}
          context={product.sku}
          changes={(updateSummary?.changing ?? []).map((item) => ({
            id: item.regionCode,
            label: item.name,
            before: item.old,
            after: item.new,
            beforeAmount: item.oldAmount,
            afterAmount: item.newAmount,
            note: item.isRequired ? 'Base region' : changedTo.has(item.regionCode) ? `Currency change: billing now in ${changedTo.get(item.regionCode)}` : customPrices?.fillNote(item.regionCode),
            detail: localTaxDetail(previewPrices.find((p) => p.regionCode === item.regionCode)),
            ...(storePrices.column.on ? { store: storeCell(item.regionCode, updateSummary?.snapshot.prices[item.regionCode]) } : {}),
          }))}
          storePrice={storePrices.column}
          unchangedCount={updateSummary?.staying.length}
          warning={reviewStale ? STALE_REVIEW_MESSAGE : undefined}
          note={platform === 'apple' ? 'Regions you did not select keep their current prices.' : undefined}
          planSubject={product.sku}
          applying={isApplying}
          applyDisabled={reviewStale}
          onApply={executeApply}
        />
      </DialogContent>
    </Dialog>
  );
}
