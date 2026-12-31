'use client';

import { pppSourceLabel, pppSourceSummary, type HouseholdPppInfo, type PppSourceInfo } from '@/components/pricing/ppp-source';
import { HouseholdPppStrategyOption } from '@/components/pricing/household-ppp-option';
import { ReferenceDataBadges, referenceDataFor } from '@/components/pricing/reference-data-badges';
import type { FreshnessEntry } from '@/lib/pricing';
import { ExistingSubscribersCell } from '@/components/pricing/existing-subscribers';
import { CustomMultipliersInput, CustomStrategyOption, FilledMarker, useCustomMultipliers } from '@/components/pricing/custom-multipliers';
import { customPricing } from '@/components/pricing/custom-fill';
import { useState, useMemo, useEffect } from 'react';
import { Calculator, Globe, DollarSign, TrendingDown, RefreshCw, Hamburger, Tv, AlertTriangle, Loader2, ArrowUpDown, ChevronUp, ChevronDown } from 'lucide-react';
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
import { RegionPriceWarnings } from '@/components/pricing/region-price-warnings';
import { LocalTaxOption } from '@/components/pricing/local-tax-option';
import { localTaxDetail, withLocalTax } from '@/components/pricing/local-tax';
import type { CalculatedPrice } from '@/lib/pricing';
import {
  describeResolvedMismatch,
  isReviewStale,
  RESOLVED_MISMATCH_MESSAGE,
  blockingMismatches,
  selectedTierTargets,
  STALE_REVIEW_MESSAGE,
  takeReviewSnapshot,
  type ReviewSnapshot,
} from '@/components/pricing/review-snapshot';
import { regionPriceCurrency } from '@/components/pricing/region-currency';
import { Badge } from '@/components/ui/badge';
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from '@/components/ui/tooltip';
import {
  getSupportedAppleTerritories,
  getTerritoryByAlpha2,
  getTerritoryByAlpha3,
  alpha2ToAlpha3,
  alpha3ToAlpha2,
} from '@/lib/apple-connect/territories';
import { useAuthStore } from '@/store/auth-store';
import { productBaseKey } from '@/lib/base-territory';
import { useAppleAppPrice } from '@/hooks/use-apple-app-price';
import { findClosestTierForCurrency, getPriceTiersForCurrency } from '@/lib/apple-connect/price-tier-data';
import { getCurrencySymbol } from '@/lib/utils/currency';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import type { AppleProductPrice } from '@/lib/apple-connect/types';
import {
  calculateBulkPrices,
  calculatePriceChange,
  formatPriceChange,
  type PricingStrategy,
  type RoundingMode,
  type DynamicPPPData,
  type DynamicExchangeRates,
  pppFillMultiplier,
} from '@/lib/pricing';
import { useUpdateAppleSubscriptionPrices, useResolveAppleSubscriptionPricePoints } from '@/hooks/use-subscriptions';
import { apiFetch } from '@/lib/web/client';
import { useAppleStoreRates } from '@/hooks/use-apple-store-rates';
import { useStorePriceColumn } from '@/hooks/use-store-prices';
import { appleSubscriptionStorePricesPath, proposedDecimal, storeAnchor, storePriceCell } from '@/components/pricing/store-price-column';

// Format price with currency
function formatPrice(price: string | number, currency: string): string {
  const amount = typeof price === 'string' ? parseFloat(price) : price;
  try {
    return new Intl.NumberFormat('en-US', {
      style: 'currency',
      currency,
    }).format(amount);
  } catch {
    return `${currency} ${amount.toFixed(2)}`;
  }
}

// Get earliest allowed effective date (2 days from now) in YYYY-MM-DD format
function getEarliestEffectiveDate(): string {
  const date = new Date();
  date.setDate(date.getDate() + 2);
  return date.toISOString().split('T')[0];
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

interface AppleSubscriptionData {
  id: string;
  productId: string;
  name: string;
  state: string;
  period: string;
  groupName?: string;
  prices: Record<string, AppleProductPrice>;
  scheduledPrices?: Record<string, AppleProductPrice>;
}

interface AppleSubscriptionBulkPricingModalProps {
  subscription: AppleSubscriptionData;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  preserveCurrentPrice: boolean;
  onPreserveCurrentPriceChange: (value: boolean) => void;
}

/** What Apply sends per territory: the target the server resolves to a price point */
type TierTarget = { targetPrice: number; currency: string };
/** The other inputs Apply sends, frozen with the targets */
type ApplyOptions = { startDate: string | null; preserveCurrentPrice: boolean };

interface PreviewPrice {
  territoryCode: string; // alpha-2 code (e.g., "US")
  territoryAlpha3: string; // alpha-3 code for API (e.g., "USA")
  countryName: string;
  currency: string;
  idealPrice: number; // Calculated price from PPP/Big Mac/etc
  tierPrice: number; // Closest Apple tier price
  tier: string | null; // Apple tier ID
  tierDifference: number; // Percentage difference between ideal and tier
  currentPrice: number | null; // Current price if exists
  priceChange: number | null; // Percentage change from current
  noTierData: boolean; // True if no tier data available for this currency
  multiplier: number; // Pricing multiplier applied to base
  multiplierSource?: 'imf-weo' | 'world-bank' | 'big-mac' | 'netflix' | 'static' | 'custom' | 'direct';
  /** Why no price could be calculated (e.g. missing exchange rate); never applied */
  error?: string;
  /** Non-fatal notes on the calculated price (e.g. a suspect index figure or stale PPP data) */
  warnings?: string[];  /** Include local tax (PRI-265): the factor applied, its source and the price without it */
  localTaxFactor?: number;
  localTaxSource?: CalculatedPrice['localTaxSource'];
  priceWithoutLocalTax?: CalculatedPrice['priceWithoutLocalTax'];
}

export function AppleSubscriptionBulkPricingModal({
  subscription,
  open,
  onOpenChange,
  preserveCurrentPrice,
  onPreserveCurrentPriceChange,
}: AppleSubscriptionBulkPricingModalProps) {
  const { data: appPrice } = useAppleAppPrice();

  const [basePrice, setBasePrice] = useState<string>('');
  const [baseRegion, setBaseRegion] = useState<string>('USA'); // alpha-3
  const custom = useCustomMultipliers();
  const [userTouchedRegion, setUserTouchedRegion] = useState(false);
  const [inputMode, setInputMode] = useState<'tier' | 'manual'>('tier');
  const [strategy, setStrategy] = useState<PricingStrategy>('ppp');
  const [rounding, setRounding] = useState<RoundingMode>('nearest-tier');
  // Opt-in, per run (PRI-265): include local tax so proceeds match
  const [includeLocalTax, setIncludeLocalTax] = useState(false);
  const [selectedRegions, setSelectedRegions] = useState<Set<string>>(new Set());
  const [startDate, setStartDate] = useState<string>('');
  const [isSaving, setIsSaving] = useState(false);
  const [showConfirmDialog, setShowConfirmDialog] = useState(false);
  const [hasInitializedSelection, setHasInitializedSelection] = useState(false);
  const [pppFetched, setPppFetched] = useState(false);
  const [exchangeRatesFetched, setExchangeRatesFetched] = useState(false);
  const [updateSummary, setUpdateSummary] = useState<{
    changing: Array<{ name: string; old: string; new: string; regionCode: string; oldAmount: number | null; newAmount: number }>;
    staying: Array<{ name: string; price: string; regionCode: string }>;
    /** Exactly what Apply sends, frozen when the review opened */
    snapshot: ReviewSnapshot<TierTarget, ApplyOptions>;
  } | null>(null);
  const [sortConfig, setSortConfig] = useState<{
    key: string;
    direction: 'asc' | 'desc' | null;
  }>({ key: 'name', direction: 'asc' });

  // PPP data from World Bank API
  const [pppData, setPppData] = useState<DynamicPPPData | null>(null);
  const [pppMetadata, setPppMetadata] = useState<PPPApiResponse['metadata'] | null>(null);
  const [pppLoading, setPppLoading] = useState(false);

  // Exchange rates from Open Exchange Rates API
  const [exchangeRates, setExchangeRates] = useState<DynamicExchangeRates | null>(null);
  const [exchangeRatesLoading, setExchangeRatesLoading] = useState(false);

  const resolveMutation = useResolveAppleSubscriptionPricePoints();
  const updateMutation = useUpdateAppleSubscriptionPrices();

  const basePriceNum = parseFloat(basePrice) || 0;
  const isApproved = subscription.state === 'APPROVED';

  // The base territory is per product: this subscription's remembered one
  // first, and only without it the app's price schedule base territory.
  const bundleId = useAuthStore((state) => state.bundleId);
  const baseKey = productBaseKey(bundleId, subscription.productId);
  const productBase = useAuthStore((state) => state.appleProductBaseTerritories?.[baseKey]);
  const setProductBase = useAuthStore((state) => state.setAppleProductBaseTerritory);
  useEffect(() => {
    if (!open || userTouchedRegion) return;
    const own = productBase ? alpha2ToAlpha3(productBase) : null;
    if (own) setBaseRegion(own);
    else if (appPrice?.baseTerritory) setBaseRegion(appPrice.baseTerritory);
  }, [open, productBase, appPrice?.baseTerritory, userTouchedRegion]);

  // When base region changes, prefill basePrice from the subscription's price
  // for that region (if it exists). Apple subs prices are keyed by alpha-2.
  useEffect(() => {
    const alpha2 = alpha3ToAlpha2(baseRegion) || baseRegion;
    const priceForRegion = subscription.prices?.[alpha2]?.customerPrice
      ?? subscription.prices?.[baseRegion]?.customerPrice;
    if (priceForRegion) {
      setBasePrice(priceForRegion);
    }
  }, [baseRegion, subscription.prices]);

  // Get all supported Apple territories
  const allTerritories = useMemo(() => {
    const supportedTerritories = getSupportedAppleTerritories();
    // Add territories with existing pricing that might not be in supported list
    const existingCodes = new Set(Object.keys(subscription.prices || {}));
    const supportedCodes = new Set(supportedTerritories.map(t => t.alpha2));

    const territories = [...supportedTerritories];

    // Add any territories with existing prices not in supported list
    for (const code of existingCodes) {
      if (!supportedCodes.has(code)) {
        const territory = getTerritoryByAlpha2(code);
        if (territory) {
          territories.push(territory);
        }
      }
    }

    return territories.sort((a, b) => a.name.localeCompare(b.name));
  }, [subscription.prices]);

  // Get all USD price tiers
  const baseCurrency = useMemo(
    () => getTerritoryByAlpha3(baseRegion)?.currency || 'USD',
    [baseRegion]
  );
  const currencyTiers = useMemo(
    () => getPriceTiersForCurrency(baseCurrency),
    [baseCurrency]
  );

  // Initialize selected regions from existing prices
  useEffect(() => {
    if (open) {
      const existingRegions = new Set(Object.keys(subscription.prices || {}));
      setSelectedRegions(existingRegions);
      if (isApproved) {
        setStartDate(getEarliestEffectiveDate());
      }
    }
  }, [open, subscription.prices, isApproved]);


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
    } finally {
      setExchangeRatesLoading(false);
      setExchangeRatesFetched(true);
    }
  };

  // Fetch PPP data and exchange rates when modal opens
  // Only depend on `open` to prevent infinite retry loops on fetch failure
  useEffect(() => {
    if (open) {
      if (!pppData && !pppLoading) {
        fetchPPPData();
      }
      if (!exchangeRates && !exchangeRatesLoading) {
        fetchExchangeRates();
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  // Get regions to apply pricing to
  const targetRegions = useMemo(() => {
    // We calculate preview for ALL territories so user can pick from the table
    return allTerritories.map((t) => t.alpha2);
  }, [allTerritories]);

  // Each territory's currency: Apple's live one (from its current price),
  // territories.ts only as a fallback (BGR, BIH, ISL, SRB differ from it)
  const actualCurrencies = useMemo(() => {
    const live: Record<string, string> = {};
    for (const [code, price] of Object.entries(subscription.prices ?? {})) {
      if (price?.currency) live[code] = price.currency;
    }
    const currencies: Record<string, string> = {};
    for (const territory of allTerritories) {
      currencies[territory.alpha2] = regionPriceCurrency(territory.alpha2, live, territory.currency);
    }
    return currencies;
  }, [allTerritories, subscription.prices]);

  // A currency without a live exchange rate is priced at the App Store's own conversion (its price
  // equalizations), else the built-in fallback rates, with a warning on the row (PRI-197). Read only when needed.
  const needsStoreRates = useMemo(
    () =>
      open &&
      exchangeRatesFetched &&
      [...Object.values(actualCurrencies), baseCurrency].some((c) => c !== 'USD' && !(exchangeRates?.rates[c] && exchangeRates.rates[c] > 0)),
    [open, exchangeRatesFetched, actualCurrencies, baseCurrency, exchangeRates]
  );
  // The same read carries the App Store's tax factors: read it too when local tax is included (PRI-265)
  const storeRatesQuery = useAppleStoreRates(subscription.id, needsStoreRates || (open && includeLocalTax));
  const storeRates = storeRatesQuery.data;
  const storeRateOptions = useMemo(() => (storeRates ? { store: storeRates } : {}), [storeRates]);
  const localTax = useMemo(
    () => withLocalTax(storeRateOptions, { include: includeLocalTax, read: storeRates, store: 'app-store', baseRegion, loading: Boolean(storeRatesQuery.isLoading) }),
    [storeRateOptions, includeLocalTax, storeRates, baseRegion, storeRatesQuery.isLoading]
  );
  const rateOptions = localTax.rateOptions;

  // "Store price" column of the review (PRI-267): Apple's equalizations of
  // the base territory's current price point, read only once switched on
  const storeBase = alpha3ToAlpha2(baseRegion) || null;
  const storePrices = useStorePriceColumn(
    appleSubscriptionStorePricesPath(subscription.id, storeBase),
    bundleId,
    'App Store',
    `${baseRegion} is not a known App Store territory`,
    storeBase ? storeAnchor(storeBase, subscription.prices[storeBase]) : null
  );
  const storeCell = (territory: string, target: TierTarget | undefined) =>
    storePriceCell(storePrices.table, territory, { currency: target?.currency ?? '', amount: target ? proposedDecimal(target.targetPrice, target.currency) : null });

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
  // Calculate preview prices with Apple tier matching
  const previewPrices = useMemo((): PreviewPrice[] => {
    if (basePriceNum <= 0) return [];

    // Base region is user-controlled state (seeded from app-level Apple base territory).
    // calculateBulkPrices accepts baseRegion as alpha-2 OR alpha-3; for Apple we pass alpha-3.
    const calculatedPrices = calculateBulkPrices(
      basePriceNum,
      customPrices ? customPrices.regions : targetRegions,
      strategy,
      rounding,
      customPrices?.relative, // customMultipliers
      pppData ?? undefined,
      actualCurrencies,
      exchangeRates ?? undefined,
      baseCurrency,
      baseRegion,
      getPriceTiersForCurrency, // tier-aware rounding for Apple
      rateOptions
    );

    // Map to preview format with Apple tier matching
    return calculatedPrices.map((calculated) => {
      const territory = getTerritoryByAlpha2(calculated.regionCode);
      const alpha3 = alpha2ToAlpha3(calculated.regionCode) || calculated.regionCode;
      const currency = calculated.currencyCode;

      // Get current price for comparison
      const currentPriceData = subscription.prices[calculated.regionCode];
      const currentPrice = currentPriceData ? parseFloat(currentPriceData.customerPrice) : null;

      // No live, store or fallback rate: left for a manual price, never a 0 / parity price mapped to a tier
      if (calculated.error) {
        return {
          territoryCode: calculated.regionCode,
          territoryAlpha3: alpha3,
          countryName: territory?.name || calculated.regionCode,
          currency,
          idealPrice: 0,
          tierPrice: 0,
          tier: null,
          tierDifference: 0,
          currentPrice,
          priceChange: null,
          noTierData: true,
          multiplier: calculated.multiplier,
          multiplierSource: calculated.multiplierSource,
          error: calculated.errorMessage ?? 'No exchange rate: set this price by hand',
        };
      }

      // Find closest Apple tier for this price/currency
      const closestTier = findClosestTierForCurrency(calculated.rawPrice, currency);

      const tierPrice = closestTier?.price ?? calculated.rawPrice;
      const tier = closestTier?.tier ?? null;
      const tierDifference = closestTier
        ? ((closestTier.price - calculated.rawPrice) / calculated.rawPrice) * 100
        : 0;

      const priceChange = currentPrice !== null
        ? calculatePriceChange(currentPrice, tierPrice)
        : null;

      return {
        territoryCode: calculated.regionCode,
        territoryAlpha3: alpha3,
        countryName: territory?.name || calculated.regionCode,
        currency,
        idealPrice: calculated.rawPrice,
        tierPrice,
        tier,
        tierDifference,
        currentPrice,
        priceChange,
        noTierData: !closestTier,
        multiplier: calculated.multiplier,
        multiplierSource: calculated.multiplierSource,
        ...(calculated.localTaxFactor !== undefined
          ? { localTaxFactor: calculated.localTaxFactor, localTaxSource: calculated.localTaxSource, priceWithoutLocalTax: calculated.priceWithoutLocalTax }
          : {}),
        warnings: calculated.warnings,
      };
    });
  }, [customPrices, basePriceNum, targetRegions, strategy, rounding, pppData, actualCurrencies, exchangeRates, subscription.prices, baseRegion, baseCurrency, rateOptions]);

  const sortedPreviewPrices = useMemo(() => {
    const items = [...previewPrices];

    if (sortConfig.key && sortConfig.direction) {
      items.sort((a, b) => {
        let aValue: string | number;
        let bValue: string | number;

        switch (sortConfig.key) {
          case 'region':
            aValue = a.territoryAlpha3;
            bValue = b.territoryAlpha3;
            break;
          case 'name':
            aValue = a.countryName;
            bValue = b.countryName;
            break;
          case 'currency':
            aValue = a.currency;
            bValue = b.currency;
            break;
          case 'multiplier':
            aValue = a.multiplier;
            bValue = b.multiplier;
            break;
          case 'current':
            aValue = a.currentPrice || 0;
            bValue = b.currentPrice || 0;
            break;
          case 'new':
            aValue = a.tierPrice;
            bValue = b.tierPrice;
            break;
          case 'change':
            aValue = a.priceChange || 0;
            bValue = b.priceChange || 0;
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
  }, [previewPrices, sortConfig]);

  // Auto-select regions where the target price deviates from current price
  useEffect(() => {
    // Only run if modal is open, we haven't initialized yet, and data fetching is COMPLETE
    // This prevents initializing selection with stale/default prices before PPP data loads
    const isFetchingComplete = pppFetched && exchangeRatesFetched;

    if (open && !hasInitializedSelection && previewPrices.length > 0 && isFetchingComplete) {
      // Safety check: ensure previewPrices first item matches a territory we expect
      const firstPreview = previewPrices[0];
      const belongsToCurrentSubscription = allTerritories.some(t => t.alpha2 === firstPreview.territoryCode);
      
      if (!belongsToCurrentSubscription) return;

      const newSelected = new Set<string>();
      
      previewPrices.forEach((preview) => {
        // Never pre-select a region whose price couldn't be calculated
        if (preview.error) return;
        // MATCH UI DISPLAY: Only pre-select if rounded change is non-zero
        // Using abs() >= 0.5 to match toFixed(0) rounding behavior seen in the table
        const isDifferent = preview.currentPrice === null || 
          Math.abs(preview.priceChange || 0) >= 0.5;

        if (isDifferent) {
          newSelected.add(preview.territoryCode);
        }
      });

      setSelectedRegions(newSelected);
      setHasInitializedSelection(true);
    }
  }, [open, previewPrices, hasInitializedSelection, allTerritories, pppFetched, exchangeRatesFetched]);

  const validSelectedCount = useMemo(() => {
    return previewPrices.filter(p => selectedRegions.has(p.territoryCode) && !p.noTierData && p.tier).length;
  }, [previewPrices, selectedRegions]);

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

  // Count warnings (large tier differences or missing tier data)
  const warningCount = useMemo(() => {
    return previewPrices.filter(p => p.noTierData || Math.abs(p.tierDifference) > 10).length;
  }, [previewPrices]);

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
    if (selectedRegions.size === allTerritories.length) {
      setSelectedRegions(new Set());
    } else {
      setSelectedRegions(new Set(allTerritories.map((t) => t.alpha2)));
    }
  };

  // Handle input mode change - snap to closest tier when switching to tier mode
  const handleInputModeChange = (mode: 'tier' | 'manual') => {
    setInputMode(mode);
    if (mode === 'tier' && basePrice) {
      const currentPrice = parseFloat(basePrice);
      if (!isNaN(currentPrice) && currentPrice > 0) {
        const closestTier = findClosestTierForCurrency(currentPrice, 'USD');
        if (closestTier) {
          setBasePrice(closestTier.price.toString());
        }
      }
    }
  };

  /** The start date and existing-subscriber choice as Apply would send them now */
  const currentApplyOptions = (): ApplyOptions => ({ startDate: isApproved && startDate ? startDate : null, preserveCurrentPrice });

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
      oldAmount: number | null;
      newAmount: number;
    }> = [];
    const staying: Array<{
      name: string;
      regionCode: string;
      price: string;
    }> = [];

    // Regions that can't be priced are left out of the review and never sent
    const selectedPreview = previewPrices.filter((p) => selectedRegions.has(p.territoryCode));
    const withoutRates = selectedPreview.filter((p) => p.error);
    if (withoutRates.length > 0) {
      toast.warning(`Skipping ${withoutRates.length} regions without an exchange rate`, {
        description: withoutRates.map((p) => p.territoryCode).join(', '),
      });
    }
    const withoutTiers = selectedPreview.filter((p) => p.noTierData && !p.error);
    if (withoutTiers.length > 0) {
      toast.warning(`Skipping ${withoutTiers.length} regions without Apple tier data`);
    }

    // The review lists, and Apply sends, exactly this snapshot
    const snapshot = takeReviewSnapshot(selectedTierTargets(previewPrices, selectedRegions), currentApplyOptions());
    if (snapshot.regions.length === 0) {
      toast.error('No valid price tiers found for any selected region');
      return;
    }

    allTerritories.forEach(territory => {
      const target = snapshot.prices[territory.alpha2];
      const currentPriceData = subscription.prices[territory.alpha2];
      const currentPriceFormatted = currentPriceData 
        ? formatPrice(currentPriceData.customerPrice, currentPriceData.currency)
        : 'None';

      if (target) {
        changing.push({
          name: territory.name,
          regionCode: territory.alpha2,
          old: currentPriceFormatted,
          new: formatPrice(target.targetPrice, target.currency),
          oldAmount: currentPriceData ? parseFloat(currentPriceData.customerPrice) : null,
          newAmount: target.targetPrice,
        });
      } else {
        staying.push({
          name: territory.name,
          regionCode: territory.alpha2,
          price: currentPriceFormatted
        });
      }
    });

    setUpdateSummary({ changing, staying, snapshot });
    setShowConfirmDialog(true);
  };

  // A PPP or exchange-rate fetch can land while the review is open: if the
  // live preview no longer matches the snapshot, the review is stale
  const reviewStale =
    showConfirmDialog && isReviewStale(updateSummary?.snapshot ?? null, selectedTierTargets(previewPrices, selectedRegions), currentApplyOptions());

  const executeApply = async () => {
    if (!updateSummary || reviewStale) {
      toast.error(STALE_REVIEW_MESSAGE);
      return;
    }
    // Only what the review showed, never the live preview
    const { snapshot } = updateSummary;
    const { startDate: snapshotStartDate, preserveCurrentPrice: snapshotPreserve } = snapshot.meta;

    setIsSaving(true);
    setShowConfirmDialog(false);

    try {
      // Phase 1: Resolve price points server-side in a single request
      const territories: Record<string, TierTarget> = { ...snapshot.prices };

      const { resolved, skipped, skippedReasons, warnings, warningCodes } = await resolveMutation.mutateAsync({
        subscriptionId: subscription.id,
        territories,
      });

      // Write only the reviewed prices: if Apple's live ladder resolved any
      // other territory to another price or currency, send nothing at all.
      // Territories the server converted into Apple's live currency
      // (CURRENCY_CONVERTED) are written with that warning, never left out.
      const mismatches = blockingMismatches(snapshot.prices, resolved, warningCodes);
      if (mismatches.length > 0) {
        toast.error(RESOLVED_MISMATCH_MESSAGE, {
          description:
            mismatches.slice(0, 3).map(describeResolvedMismatch).join('; ') +
            (mismatches.length > 3 ? ` and ${mismatches.length - 3} more` : ''),
        });
        return;
      }

      const skipCount = skipped.length;
      const skipDetails = skipped
        .slice(0, 3)
        .map((code) => (skippedReasons?.[code] ? `${code}: ${skippedReasons[code]}` : code))
        .join('; ') + (skipCount > 3 ? ` and ${skipCount - 3} more` : '');

      if (Object.keys(resolved).length === 0) {
        toast.error('Failed to resolve any prices to Apple price points', {
          description: skipCount > 0 ? skipDetails : undefined,
        });
        return;
      }

      // Phase 2: Build prices payload and update via streaming mutation
      const prices: Record<string, { pricePointId: string; startDate?: string }> = {};
      for (const [territoryCode, { pricePointId }] of Object.entries(resolved)) {
        prices[territoryCode] = {
          pricePointId,
          ...(snapshotStartDate ? { startDate: snapshotStartDate } : {}),
        };
      }

      await updateMutation.mutateAsync({
        subscriptionId: subscription.id,
        prices,
        preserveCurrentPrice: snapshotPreserve,
      });

      const successCount = Object.keys(resolved).length;
      // Territories priced with a caveat (e.g. a currency Apple's price points didn't report)
      const warned = Object.entries(warnings ?? {}).filter(([code]) => code in resolved);
      const warningDetails = warned
        .slice(0, 3)
        .map(([code, message]) => `${code}: ${message}`)
        .join('; ') + (warned.length > 3 ? ` and ${warned.length - 3} more` : '');
      if (skipCount > 0) {
        toast.warning(`Updated ${successCount} regions, ${skipCount} skipped`, {
          description: warned.length > 0 ? `${skipDetails}. Warnings: ${warningDetails}` : skipDetails,
        });
      } else if (warned.length > 0) {
        toast.warning(`Updated ${successCount} regions, ${warned.length} with a warning`, {
          description: warningDetails,
        });
      } else {
        toast.success(`Updated prices for ${successCount} regions`);
      }
      onOpenChange(false);
    } catch (error) {
      toast.error(
        error instanceof Error ? error.message : 'Failed to update prices'
      );
    } finally {
      setIsSaving(false);
    }
  };

  // Reset form when modal opens
  const handleOpenChange = (newOpen: boolean) => {
    if (newOpen) {
      // Initialize base price from existing US price or first available price
      const usPrice = subscription.prices?.['US'] || subscription.prices?.['USA'];
      const firstPrice = Object.values(subscription.prices || {})[0];
      const initialPrice = usPrice?.customerPrice || firstPrice?.customerPrice || '';
      
      setBasePrice(initialPrice);
      setInputMode('tier');
      setStrategy('ppp');
      setRounding('nearest-tier');
      setIncludeLocalTax(false);
      setUserTouchedRegion(false);
      setHasInitializedSelection(false);
      if (isApproved) {
        setStartDate(getEarliestEffectiveDate());
      } else {
        setStartDate('');
      }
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
            Set a base price for <strong>{subscription.productId}</strong> and automatically calculate regional prices mapped to Apple&apos;s price tiers.
          </DialogDescription>
        </DialogHeader>

        <div className="flex-1 min-h-0 overflow-y-auto pr-4">
          <div className="space-y-6 py-4">
            {/* Base Region, Base Price and Effective Date Row */}
            <div className="flex gap-8 flex-wrap">
              {/* Base Region picker */}
              <div className="space-y-2">
                <Label htmlFor="base-region">Base Country / Region</Label>
                <Select
                  value={baseRegion}
                  onValueChange={(v) => {
                    setBaseRegion(v);
                    setUserTouchedRegion(true);
                    // Remembered for this subscription only
                    const alpha2 = alpha3ToAlpha2(v);
                    if (alpha2) setProductBase(baseKey, alpha2);
                  }}
                >
                  <SelectTrigger id="base-region" className="w-56">
                    <SelectValue placeholder="Select region" />
                  </SelectTrigger>
                  <SelectContent className="max-h-64">
                    {getSupportedAppleTerritories().map((t) => (
                      <SelectItem key={t.alpha3} value={t.alpha3}>
                        {t.alpha3} — {t.name} ({t.currency})
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>

              {/* Base Price Input */}
              <div className="space-y-2">
                <Label>
                  Base Price ({getTerritoryByAlpha3(baseRegion)?.currency || 'USD'} — {baseRegion})
                </Label>
                <Tabs value={inputMode} onValueChange={(v) => handleInputModeChange(v as 'tier' | 'manual')}>
                  <TabsList className="grid w-full grid-cols-2 max-w-xs">
                    <TabsTrigger value="tier" disabled={currencyTiers.length === 0}>
                      Select Tier
                    </TabsTrigger>
                    <TabsTrigger value="manual">Enter Price</TabsTrigger>
                  </TabsList>

                  <TabsContent value="tier" className="mt-3">
                    {currencyTiers.length === 0 ? (
                      <p className="text-xs text-muted-foreground">
                        No Apple tier data available for {baseCurrency}. Use Manual instead.
                      </p>
                    ) : (
                      <>
                        <Select value={basePrice} onValueChange={setBasePrice}>
                          <SelectTrigger className="w-48">
                            <SelectValue placeholder="Select a price tier" />
                          </SelectTrigger>
                          <SelectContent className="max-h-64">
                            {currencyTiers.map((tier) => (
                              <SelectItem key={tier.tier} value={tier.price.toString()}>
                                {getCurrencySymbol(baseCurrency)}{tier.price.toFixed(2)}
                              </SelectItem>
                            ))}
                          </SelectContent>
                        </Select>
                        <p className="text-xs text-muted-foreground mt-2">
                          Select from Apple&apos;s {currencyTiers.length} available {baseCurrency} price tiers
                        </p>
                      </>
                    )}
                  </TabsContent>

                  <TabsContent value="manual" className="mt-3">
                    <div className="relative">
                      <DollarSign className="absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-muted-foreground" />
                      <Input
                        id="base-price"
                        type="number"
                        step="0.01"
                        min="0"
                        placeholder="9.99"
                        value={basePrice}
                        onChange={(e) => setBasePrice(e.target.value)}
                        className="pl-9 w-48"
                      />
                    </div>
                    <p className="text-xs text-muted-foreground mt-2">
                      Enter any price - it will be matched to the closest Apple tier
                    </p>
                  </TabsContent>
                </Tabs>
              </div>

              {/* Effective Date for Approved Subscriptions */}
              {isApproved && (
                <div className="space-y-2">
                  <Label htmlFor="start-date">Effective Date</Label>
                  <div className="pt-[36px]">
                    <input
                      id="start-date"
                      type="date"
                      value={startDate}
                      min={getEarliestEffectiveDate()}
                      onChange={(e) => setStartDate(e.target.value)}
                      className="flex h-10 w-48 rounded-md border border-input bg-background px-3 py-2 text-sm ring-offset-background file:border-0 file:bg-transparent file:text-sm file:font-medium placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 disabled:cursor-not-allowed disabled:opacity-50"
                    />
                    <p className="text-xs text-muted-foreground mt-2">
                      Future date required for approved subscriptions.
                    </p>
                  </div>
                </div>
              )}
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
                    </TooltipContent>
                  </Tooltip>
                  <CustomStrategyOption checked={strategy === 'custom'} onSelect={() => setStrategy('custom')} />
                </div>
              </TooltipProvider>
              {strategy === 'custom' && <CustomMultipliersInput custom={custom} baseRegion={baseRegion} pricing={customPrices} />}
              <LocalTaxOption id="include-local-tax" checked={includeLocalTax} onCheckedChange={setIncludeLocalTax} store="app-store" state={localTax} />
            <ReferenceDataBadges entries={pppMetadata?.freshness} only={referenceDataFor(strategy, { pppFills: Object.keys(customPrices?.filled ?? {}).length > 0, appleTiers: true })} />
            </div>

            {/* Rounding mode */}
            <div className="space-y-3">
              <Label>Rounding</Label>
              <div className="grid grid-cols-3 gap-2">
                <label className="flex items-center gap-2 p-3 rounded-lg border cursor-pointer hover:bg-muted/50 transition-colors has-[:checked]:border-primary has-[:checked]:bg-primary/5">
                  <input
                    type="radio"
                    name="rounding"
                    value="nearest-tier"
                    checked={rounding === 'nearest-tier'}
                    onChange={() => setRounding('nearest-tier')}
                    className="sr-only"
                  />
                  <span className="text-sm font-medium truncate">Nearest tier</span>
                </label>
                <label className="flex items-center gap-2 p-3 rounded-lg border cursor-pointer hover:bg-muted/50 transition-colors has-[:checked]:border-primary has-[:checked]:bg-primary/5">
                  <input
                    type="radio"
                    name="rounding"
                    value="nearest-99"
                    checked={rounding === 'nearest-99'}
                    onChange={() => setRounding('nearest-99')}
                    className="sr-only"
                  />
                  <span className="text-sm font-medium truncate">Nearest .99</span>
                </label>
                <label className="flex items-center gap-2 p-3 rounded-lg border cursor-pointer hover:bg-muted/50 transition-colors has-[:checked]:border-primary has-[:checked]:bg-primary/5">
                  <input
                    type="radio"
                    name="rounding"
                    value="round-up"
                    checked={rounding === 'round-up'}
                    onChange={() => setRounding('round-up')}
                    className="sr-only"
                  />
                  <span className="text-sm font-medium truncate">Round up</span>
                </label>
                <label className="flex items-center gap-2 p-3 rounded-lg border cursor-pointer hover:bg-muted/50 transition-colors has-[:checked]:border-primary has-[:checked]:bg-primary/5">
                  <input
                    type="radio"
                    name="rounding"
                    value="nearest-x9"
                    checked={rounding === 'nearest-x9'}
                    onChange={() => setRounding('nearest-x9')}
                    className="sr-only"
                  />
                  <span className="text-sm font-medium truncate">Nearest .x9</span>
                </label>
                <label className="flex items-center gap-2 p-3 rounded-lg border cursor-pointer hover:bg-muted/50 transition-colors has-[:checked]:border-primary has-[:checked]:bg-primary/5">
                  <input
                    type="radio"
                    name="rounding"
                    value="round-up-x9"
                    checked={rounding === 'round-up-x9'}
                    onChange={() => setRounding('round-up-x9')}
                    className="sr-only"
                  />
                  <span className="text-sm font-medium truncate">Round up to .x9</span>
                </label>
              </div>
              <p className="text-xs text-muted-foreground">
                {rounding === 'nearest-tier' && 'Snaps to the closest Apple tier price.'}
                {rounding === 'nearest-99' && 'Closest .99 ending by absolute distance.'}
                {rounding === 'round-up' && 'Always rounds up to the next .99 ending.'}
                {rounding === 'nearest-x9' && 'Closest price ending in 9 (4.23 to 4.19, 4.26 to 4.29).'}
                {rounding === 'round-up-x9' && 'Always rounds up to the next price ending in 9 (4.23 to 4.29).'}
              </p>
            </div>


            {/* Preserve Existing Subscriber Prices */}
            <div className="space-y-3">
              <label className="flex items-center gap-2 cursor-pointer">
                <Checkbox
                  checked={preserveCurrentPrice}
                  onCheckedChange={(checked) => onPreserveCurrentPriceChange(checked === true)}
                />
                <span className="text-sm font-medium">Preserve existing subscriber prices</span>
              </label>
              <p className="text-xs text-muted-foreground ml-6">
                For increases: existing subscribers keep their current price and only new subscribers pay more.
                Decreases always reach existing subscribers. Without it, Apple notifies subscribers of an increase, and
                asks for their consent when it is over its limits (see the Existing subscribers column).
              </p>
            </div>

            {/* Preview Table */}
            {previewPrices.length > 0 && (
              <div className="space-y-2">
                <div className="flex items-center justify-between">
                  <div className="flex flex-col">
                    <Label>Regions & Preview ({selectedRegions.size} selected)</Label>
                    {warningCount > 0 && (
                      <div className="flex items-center gap-1 text-change mt-1">
                        <AlertTriangle className="h-3 w-3" />
                        <span className="text-[10px]">{warningCount} regions with issues</span>
                      </div>
                    )}
                  </div>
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
                        previewPrices.forEach((preview) => {
                          if (preview.noTierData) return;
                          const isDifferent =
                            preview.currentPrice === null ||
                            (preview.priceChange !== null && Math.abs(preview.priceChange) >= 0.5);
                          if (isDifferent) next.add(preview.territoryCode);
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
                      onClick={() => setSelectedRegions(new Set(allTerritories.map(t => t.alpha2)))}
                      disabled={selectedRegions.size === allTerritories.length}
                    >
                      Select All
                    </Button>
                  </div>
                </div>
                <div className="border rounded-lg">
                  <ScrollArea className="h-72">
                    <TooltipProvider delayDuration={100}>
                    <Table>
                      <TableHeader className="sticky top-0 bg-background z-10 shadow-sm">
                        <TableRow>
                          <TableHead className="w-12">
                            <Checkbox 
                              checked={selectedRegions.size === allTerritories.length}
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
                              New {getSortIcon('new')}
                            </div>
                          </TableHead>
                          <TableHead className="text-right cursor-pointer hover:bg-muted/50 transition-colors" onClick={() => requestSort('change')}>
                            <div className="flex items-center justify-end">
                              Change {getSortIcon('change')}
                            </div>
                          </TableHead>
                          <TableHead className="text-right">Current proceeds</TableHead>
                          <TableHead>Existing subscribers</TableHead>
                        </TableRow>
                      </TableHeader>
                      <TableBody>
                        {sortedPreviewPrices.map((preview) => {
                          const isSelected = selectedRegions.has(preview.territoryCode);
                          const rowClassName = preview.noTierData
                            ? 'bg-destructive/10'
                            : !isSelected ? 'opacity-50' : '';

                          return (
                            <TableRow key={preview.territoryCode} className={rowClassName}>
                              <TableCell>
                                <Checkbox
                                  checked={isSelected && !preview.error}
                                  disabled={!!preview.error}
                                  onCheckedChange={() => toggleRegion(preview.territoryCode)}
                                  aria-label={`Select ${preview.territoryCode}`}
                                />
                              </TableCell>
                              <TableCell>
                                <Badge variant="outline">
                                  {preview.territoryAlpha3}
                                </Badge>
                              </TableCell>
                              <TableCell className="text-sm">
                                {preview.countryName}
                              </TableCell>
                              <TableCell className="text-sm text-muted-foreground">
                                {preview.currency}
                              </TableCell>
                              <TableCell className="text-right text-sm">
                                <Tooltip>
                                  <TooltipTrigger asChild>
                                    <span className={
                                      preview.multiplier < 1
                                        ? 'text-success-foreground cursor-help'
                                        : preview.multiplier > 1
                                        ? 'text-change cursor-help'
                                        : 'text-muted-foreground cursor-help'
                                    }>
                                      {preview.multiplier.toFixed(2)}×
                                      <FilledMarker note={customPrices?.fillNote(preview.territoryAlpha3)} />
                                    </span>
                                  </TooltipTrigger>
                                  <TooltipContent side="top">
                                    <p className="text-xs">
                                      {pppSourceLabel(preview.multiplierSource, pppData?.[preview.territoryCode], strategy)}
                                      {preview.multiplierSource === 'big-mac' && 'Big Mac Index'}
                                      {preview.multiplierSource === 'netflix' && 'Netflix Price Index'}
                                      {preview.multiplierSource === 'static' && 'Static fallback data'}
                                      {preview.multiplierSource === 'custom' && (customPrices?.fillNote(preview.territoryAlpha3) ?? 'Custom multiplier')}
                                      {preview.multiplierSource === 'direct' && 'Direct conversion (1:1)'}
                                    </p>
                                    <p className="text-xs text-muted-foreground">
                                      Relative to base: {preview.multiplier.toFixed(2)}×
                                    </p>
                                  </TooltipContent>
                                </Tooltip>
                              </TableCell>
                              <TableCell className="text-right text-sm text-muted-foreground">
                                {preview.currentPrice !== null
                                  ? formatPrice(preview.currentPrice, preview.currency)
                                  : '-'}
                              </TableCell>
                              <TableCell className="text-right font-medium">
                                {preview.error ? (
                                  <Tooltip>
                                    <TooltipTrigger asChild>
                                      <span className="inline-flex items-center gap-1 text-xs text-destructive cursor-help">
                                        <AlertTriangle className="h-3 w-3" />
                                        Needs a manual price
                                      </span>
                                    </TooltipTrigger>
                                    <TooltipContent side="top">
                                      <p className="text-xs">{preview.error}. Bulk pricing leaves this region unchanged.</p>
                                    </TooltipContent>
                                  </Tooltip>
                                ) : preview.noTierData ? (
                                  <span className="text-destructive">No tier data</span>
                                ) : (
                                  <Tooltip>
                                    <TooltipTrigger asChild>
                                      <span className="cursor-help">
                                        {formatPrice(preview.tierPrice, preview.currency)}
                                      </span>
                                    </TooltipTrigger>
                                    <TooltipContent side="top" className="max-w-xs">
                                      <p className="text-xs font-medium mb-1">
                                        {baseCurrency} → {preview.currency} Calculation
                                      </p>
                                      <div className="text-xs text-muted-foreground space-y-0.5">
                                        <p>1. Base price: {basePriceNum.toFixed(2)} {baseCurrency} ({baseRegion})</p>
                                        <p>2. Relative Adjustment: {preview.multiplier.toFixed(2)}×</p>
                                        <p>3. Adjusted Price: {(basePriceNum * preview.multiplier).toFixed(2)} {baseCurrency}</p>
                                        {baseCurrency !== preview.currency && (
                                          <p>4. Exchange Rate ({baseCurrency}→{preview.currency}): {(preview.idealPrice / (basePriceNum * preview.multiplier)).toFixed(4)}</p>
                                        )}
                                        <p>{baseCurrency !== preview.currency ? '5' : '4'}. Ideal Target: {preview.idealPrice.toFixed(2)} {preview.currency}</p>
                                        {preview.tier && (
                                          <p>{baseCurrency !== preview.currency ? '6' : '5'}. Apple Tier: Tier {preview.tier} ({formatPrice(preview.tierPrice, preview.currency)})</p>
                                        )}
                                      </div>
                                    </TooltipContent>
                                  </Tooltip>
                                )}
                                {!preview.noTierData && <RegionPriceWarnings warnings={priceWarnings(preview)} />}
                                {localTaxDetail(preview) && <p className="mt-1 text-xs font-normal text-muted-foreground">{localTaxDetail(preview)}</p>}
                              </TableCell>
                              <TableCell className="text-right">
                                {preview.priceChange !== null ? (
                                  <span
                                    className={
                                      preview.priceChange > 0
                                        ? 'text-destructive'
                                        : preview.priceChange < 0
                                        ? 'text-success-foreground'
                                        : 'text-muted-foreground'
                                    }
                                  >
                                    {formatPriceChange(preview.priceChange)}
                                  </span>
                                ) : (
                                  <span className="text-success-foreground">New</span>
                                )}
                              </TableCell>
                              <TableCell className="text-right text-sm text-muted-foreground">
                                {subscription.prices[preview.territoryCode]?.proceeds
                                  ? formatPrice(parseFloat(subscription.prices[preview.territoryCode].proceeds), preview.currency)
                                  : '-'}
                              </TableCell>
                              <TableCell className="text-xs">
                                <ExistingSubscribersCell
                                  territory={preview.territoryCode}
                                  current={subscription.prices[preview.territoryCode] ?? null}
                                  newPrice={preview.error || preview.noTierData ? null : preview.tierPrice}
                                  currency={preview.currency}
                                  preserveCurrentPrice={preserveCurrentPrice}
                                />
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
            )}
          </div>
        </div>

        <DialogFooter className="flex-shrink-0 border-t pt-4 mt-4">
          <Button variant="outline" onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          <Button
            onClick={handleApplyClick}
            disabled={previewPrices.length === 0 || isSaving || resolveMutation.isPending || updateMutation.isPending || localTax.pending}
          >
            {isSaving || resolveMutation.isPending || updateMutation.isPending ? (
              <>
                <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                {resolveMutation.isPending && resolveMutation.progress
                  ? `Resolving price points ${resolveMutation.progress.completed} of ${resolveMutation.progress.total}...`
                  : updateMutation.progress
                    ? `${updateMutation.progress.phase === 'delete' ? 'Clearing' : 'Updating'} ${updateMutation.progress.completed} of ${updateMutation.progress.total}...`
                    : 'Resolving price points...'}
              </>
            ) : (
              `Apply to ${validSelectedCount} Regions`
            )}
          </Button>
        </DialogFooter>

        {/* Review step (Atlas ReviewDialog) */}
        <ReviewDialog
          open={showConfirmDialog}
          onOpenChange={setShowConfirmDialog}
          context={subscription.name || subscription.productId}
          changes={(updateSummary?.changing ?? []).map((item) => ({
            id: item.regionCode,
            label: item.name,
            before: item.old,
            after: item.new,
            beforeAmount: item.oldAmount,
            afterAmount: item.newAmount,
            note: customPrices?.fillNote(item.regionCode),
            detail: localTaxDetail(previewPrices.find((p) => p.territoryCode === item.regionCode)),
            ...(storePrices.column.on ? { store: storeCell(item.regionCode, updateSummary?.snapshot.prices[item.regionCode]) } : {}),
          }))}
          storePrice={storePrices.column}
          unchangedCount={updateSummary?.staying.length}
          warning={
            reviewStale ? (
              STALE_REVIEW_MESSAGE
            ) : updateSummary?.snapshot.meta.startDate ? (
              <>New prices take effect on {updateSummary.snapshot.meta.startDate}.</>
            ) : undefined
          }
          note={
            (updateSummary?.snapshot.meta.preserveCurrentPrice ?? preserveCurrentPrice)
              ? 'Existing subscribers keep their current price; new prices apply to new subscribers. Decreases reach everyone.'
              : 'Existing subscribers move to the new prices too. Apple notifies them of any increase.'
          }
          planSubject={subscription.productId}
          applying={isSaving}
          applyDisabled={reviewStale}
          onApply={executeApply}
        />
      </DialogContent>
    </Dialog>
  );
}
