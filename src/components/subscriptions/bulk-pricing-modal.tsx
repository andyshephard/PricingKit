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
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { getCurrencySymbol } from '@/lib/utils/currency';
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from '@/components/ui/tooltip';
import type { Money, Subscription, BasePlan } from '@/lib/google-play/types';
import {
  GOOGLE_PLAY_REGIONS,
  formatMoney,
  moneyToNumber,
} from '@/lib/google-play/types';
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
import { useUpdateBasePlanPrices } from '@/hooks/use-subscriptions';
import { apiFetch } from '@/lib/web/client';
import { useRegionCurrencies } from '@/hooks/use-region-currencies';
import { useStorePriceColumn } from '@/hooks/use-store-prices';
import { playStorePricesPath, storePriceCell } from '@/components/pricing/store-price-column';
import { useAuthStore } from '@/store/auth-store';
import { RegionCurrencyBadge, RegionCurrencyNotice } from '@/components/pricing/region-currency-notice';
import { billingCurrencies, describeStoredCurrencyChange, storedCurrencyChanges, unpricedCurrencyChanges } from '@/components/pricing/region-currency';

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

interface SubscriptionBulkPricingModalProps {
  subscription: Subscription;
  basePlan: BasePlan;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

export function SubscriptionBulkPricingModal({
  subscription,
  basePlan,
  open,
  onOpenChange,
}: SubscriptionBulkPricingModalProps) {
  const [basePrice, setBasePrice] = useState<string>('');
  const [baseRegion, setBaseRegion] = useState<string>('US');
  const custom = useCustomMultipliers();
  const [strategy, setStrategy] = useState<PricingStrategy>('ppp');
  const [rounding, setRounding] = useState<RoundingMode>('nearest-99');
  // Opt-in, per run (PRI-265): include local tax so proceeds match
  const [includeLocalTax, setIncludeLocalTax] = useState(false);
  const [selectedRegions, setSelectedRegions] = useState<Set<string>>(new Set());

  // PPP data from World Bank API
  const [pppData, setPppData] = useState<DynamicPPPData | null>(null);
  const [pppMetadata, setPppMetadata] = useState<PPPApiResponse['metadata'] | null>(null);
  const [pppLoading, setPppLoading] = useState(false);

  // Exchange rates from Open Exchange Rates API
  const [exchangeRates, setExchangeRates] = useState<DynamicExchangeRates | null>(null);
  const [exchangeRatesLoading, setExchangeRatesLoading] = useState(false);

  const updateMutation = useUpdateBasePlanPrices('google');
  const [isApplying, setIsApplying] = useState(false);
  const [showConfirmDialog, setShowConfirmDialog] = useState(false);
  const [hasInitializedSelection, setHasInitializedSelection] = useState(false);
  const [pppFetched, setPppFetched] = useState(false);
  const [exchangeRatesFetched, setExchangeRatesFetched] = useState(false);
  const [updateSummary, setUpdateSummary] = useState<{
    changing: Array<{ name: string; old: string; new: string; regionCode: string; oldAmount: number | null; newAmount: number }>;
    staying: Array<{ name: string; price: string; regionCode: string }>;
    /** Exactly what Apply sends, frozen when the review opened */
    snapshot: ReviewSnapshot<Money>;
  } | null>(null);
  const [sortConfig, setSortConfig] = useState<{
    key: string;
    direction: 'asc' | 'desc' | null;
  }>({ key: 'name', direction: 'asc' });

  const basePriceNum = parseFloat(basePrice) || 0;

  // Normalize prices from subscription data (handles both Google and Apple formats)
  // Must be calculated before allRegions so we can include territories with existing pricing
  const normalizedPrices = useMemo(() => {
    const prices: Record<string, Money> = {};
    if (basePlan.regionalConfigs) {
      for (const config of basePlan.regionalConfigs) {
        if (config.price) {
          prices[config.regionCode] = config.price;
        }
      }
    }
    return prices;
  }, [basePlan.regionalConfigs]);

  // Get Google Play regions sorted by country name
  const allRegions = useMemo(() => {
    return [...GOOGLE_PLAY_REGIONS].sort((a, b) => a.name.localeCompare(b.name));
  }, []);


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
    // We calculate preview for ALL regions so user can pick from the table
    return allRegions.map((r) => r.code);
  }, [allRegions]);

  // Google Play's billing currency per region now (live, shared with the base
  // plan page). A region Play moved to a new currency (AR: ARS -> USD) is
  // flagged and priced in the new one, never the stored price's.
  const regionCurrenciesQuery = useRegionCurrencies();
  const regionCurrencies = regionCurrenciesQuery.data;
  const liveCurrencies = regionCurrencies?.currencies;
  // Play's own USD conversion: the rate for a currency the live exchange rates lack, before the fallback table (PRI-197)
  const googleUsdRates = regionCurrencies?.usdRates;
  const storeRateOptions = useMemo(() => (googleUsdRates ? { store: { store: 'google-play' as const, regions: googleUsdRates } } : {}), [googleUsdRates]);
  // Include local tax (PRI-265): Play's tax per region from the same conversion, relative to the base region
  const localTax = useMemo(
    () =>
      withLocalTax(storeRateOptions, {
        include: includeLocalTax,
        read: regionCurrencies ? { store: 'google-play', taxFactors: regionCurrencies.taxFactors } : undefined,
        store: 'google-play',
        baseRegion,
        loading: Boolean(regionCurrenciesQuery.isLoading),
      }),
    [storeRateOptions, includeLocalTax, regionCurrencies, baseRegion, regionCurrenciesQuery.isLoading]
  );
  const rateOptions = localTax.rateOptions;
  const currencyChanges = useMemo(() => storedCurrencyChanges(normalizedPrices, liveCurrencies), [normalizedPrices, liveCurrencies]);
  const changedTo = useMemo(() => new Map(currencyChanges.map((c) => [c.region, c.to])), [currencyChanges]);

  // The currency each region is priced in: Play's live one, else the stored price's
  const actualCurrencies = useMemo(() => billingCurrencies(normalizedPrices, liveCurrencies), [normalizedPrices, liveCurrencies]);

  // Currency derived from selected base region.
  const baseCurrency = useMemo(() => {
    return liveCurrencies?.[baseRegion] || GOOGLE_PLAY_REGIONS.find((r) => r.code === baseRegion)?.currency || 'USD';
  }, [baseRegion, liveCurrencies]);

  // When the base region changes, prefill basePrice from the base plan's existing
  // price for that region, if it has one.
  useEffect(() => {
    const config = basePlan.regionalConfigs?.find((rc) => rc.regionCode === baseRegion);
    // Not from a price in a currency Play no longer bills the region in
    if (config?.price && config.price.currencyCode === baseCurrency) {
      setBasePrice(moneyToNumber(config.price).toString());
    }
  }, [baseRegion, basePlan.regionalConfigs, baseCurrency]);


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
  // Calculate preview prices
  const previewPrices = useMemo(() => {
    if (basePriceNum < 0) return [];

    return calculateBulkPrices(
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
      undefined,
      rateOptions
    );
  }, [customPrices, basePriceNum, targetRegions, strategy, rounding, pppData, actualCurrencies, exchangeRates, baseCurrency, baseRegion, rateOptions]);

  // Get current price for a region
  const getCurrentPrice = useCallback((regionCode: string): Money | null => {
    return normalizedPrices[regionCode] || null;
  }, [normalizedPrices]);

  // "Store price" column of the review (PRI-267): Play's conversion of the
  // base region's current price, read only once switched on
  const packageName = useAuthStore((state) => state.packageName);
  const storePrices = useStorePriceColumn(playStorePricesPath(baseRegion, getCurrentPrice(baseRegion)), packageName, 'Google Play', `${baseRegion} has no current price to convert`);
  const storeCell = (regionCode: string, price: Money | undefined) => {
    let amount: string | null = null;
    try {
      amount = price ? moneyToDecimal(price.units, price.nanos) : null;
    } catch {
      amount = null;
    }
    return storePriceCell(storePrices.table, regionCode, { currency: price?.currencyCode ?? '', amount });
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
      // Safety check: ensure previewPrices first item matches a region we expect
      const firstPreview = previewPrices[0];
      const belongsToCurrentSubscription = allRegions.some(r => r.code === firstPreview.regionCode);
      
      if (!belongsToCurrentSubscription) return;

      const newSelected = new Set<string>();
      
      previewPrices.forEach((calculated) => {
        // Never pre-select a region whose price couldn't be calculated
        if (calculated.error) return;
        const current = getCurrentPrice(calculated.regionCode);
        const target = calculated.price;

        const currentNum = current ? moneyToNumber(current) : 0;
        const targetNum = moneyToNumber(target);
        
        // Calculate the same change percentage as the "Change" column
        const change = calculatePriceChange(currentNum, targetNum);
        
        // MATCH UI DISPLAY: Only pre-select if rounded change is non-zero
        // Using abs() >= 0.5 to match toFixed(0) rounding behavior seen in the table
        const isDifferent = !current || Math.abs(change) >= 0.5;

        if (isDifferent) {
          newSelected.add(calculated.regionCode);
        }
      });

      setSelectedRegions(newSelected);
      setHasInitializedSelection(true);
    }
  }, [open, previewPrices, hasInitializedSelection, allRegions, pppFetched, exchangeRatesFetched, getCurrentPrice]);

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

    // Regions whose price couldn't be calculated are never applied
    const flagged = previewPrices.filter((p) => p.error && selectedRegions.has(p.regionCode));
    if (flagged.length > 0) {
      toast.warning(
        `${flagged.length} region${flagged.length !== 1 ? 's' : ''} will be skipped: no exchange rate`,
        { description: flagged.map((p) => p.regionCode).join(', ') }
      );
    }

    // A price below the region's published Google Play minimum is raised to it (the review shows, and Apply sends, the raised price)
    const { prices: sendable, raised } = raiseToPlayMinimum(selectedRegionPrices(previewPrices, selectedRegions));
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
      const newPrice = snapshot.prices[region.code];
      const currentPrice = getCurrentPrice(region.code);
      const currentPriceFormatted = currentPrice ? formatMoney(currentPrice) : 'None';

      if (newPrice) {
        changing.push({
          name: region.name,
          regionCode: region.code,
          old: currentPriceFormatted,
          new: formatMoney(newPrice),
          // No percentage across currencies (ARS 9999 -> USD 4.99)
          oldAmount: currentPrice && currentPrice.currencyCode === newPrice.currencyCode ? moneyToNumber(currentPrice) : null,
          newAmount: moneyToNumber(newPrice),
        });
      } else {
        staying.push({
          name: region.name,
          regionCode: region.code,
          price: currentPriceFormatted
        });
      }
    });

    setUpdateSummary({ changing, staying, snapshot });
    setShowConfirmDialog(true);
  };

  // A PPP or exchange-rate fetch can land while the review is open: if the
  // live preview no longer matches the snapshot, the review is stale
  const reviewStale = showConfirmDialog && isReviewStale(updateSummary?.snapshot ?? null, raiseToPlayMinimum(selectedRegionPrices(previewPrices, selectedRegions)).prices);

  const executeApply = async () => {
    if (!updateSummary || reviewStale) {
      toast.error(STALE_REVIEW_MESSAGE);
      return;
    }
    // Only what the review showed, never the live preview
    const { snapshot } = updateSummary;
    const regionalConfigs = snapshot.regions.map((regionCode) => ({ regionCode, price: snapshot.prices[regionCode] }));

    if (regionalConfigs.length === 0) {
      toast.error('No regions selected to update');
      return;
    }

    setIsApplying(true);
    setShowConfirmDialog(false);
    try {
      await updateMutation.mutateAsync({
        productId: subscription.productId,
        basePlanId: basePlan.basePlanId,
        regionalConfigs,
      });
      toast.success(`Updated prices for ${regionalConfigs.length} regions`);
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
      // Initialize base price from existing US price or first available price
      const usConfig = basePlan.regionalConfigs?.find(rc => rc.regionCode === 'US');
      const firstConfig = basePlan.regionalConfigs?.[0];
      const initialPrice = usConfig?.price 
        ? moneyToNumber(usConfig.price).toString() 
        : (firstConfig?.price ? moneyToNumber(firstConfig.price).toString() : '');

      setBasePrice(initialPrice);
      setStrategy('ppp');
      setRounding('nearest-99');
      setIncludeLocalTax(false);
      setHasInitializedSelection(false);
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
            Set a base USD price for <strong>{basePlan.basePlanId}</strong> and automatically calculate regional prices.
          </DialogDescription>
        </DialogHeader>

        <div className="flex-1 min-h-0 overflow-y-auto pr-4">
        <div className="space-y-6 py-4">
          {/* Base Region + Price */}
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            <div className="space-y-2">
              <Label htmlFor="base-region">Base Country / Region</Label>
              <Select value={baseRegion} onValueChange={setBaseRegion}>
                <SelectTrigger id="base-region" className="w-full md:w-72">
                  <SelectValue placeholder="Select region" />
                </SelectTrigger>
                <SelectContent className="max-h-64">
                  {[...GOOGLE_PLAY_REGIONS]
                    .sort((a, b) => a.name.localeCompare(b.name))
                    .map((r) => (
                      <SelectItem key={r.code} value={r.code}>
                        {r.code} — {r.name} ({r.currency})
                      </SelectItem>
                    ))}
                </SelectContent>
              </Select>
            </div>

            <div className="space-y-2">
              <Label htmlFor="base-price">
                Base Price ({baseCurrency} — {baseRegion})
              </Label>
              <div className="relative">
                <span className="absolute left-3 top-1/2 -translate-y-1/2 text-sm text-muted-foreground">
                  {getCurrencySymbol(baseCurrency)}
                </span>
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
                  </TooltipContent>
                </Tooltip>
                <CustomStrategyOption checked={strategy === 'custom'} onSelect={() => setStrategy('custom')} />
              </div>
            </TooltipProvider>
            {strategy === 'custom' && <CustomMultipliersInput custom={custom} baseRegion={baseRegion} pricing={customPrices} />}
            <LocalTaxOption id="include-local-tax" checked={includeLocalTax} onCheckedChange={setIncludeLocalTax} store="google-play" state={localTax} />
            <ReferenceDataBadges entries={pppMetadata?.freshness} only={referenceDataFor(strategy, { pppFills: Object.keys(customPrices?.filled ?? {}).length > 0, appleTiers: false })} />
          </div>

          {/* Rounding Options */}
          <div className="space-y-3">
            <Label>Price Rounding</Label>
            <div className="flex gap-4 flex-wrap">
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
              {rounding === 'nearest-99' && 'Closest .99 ending by absolute distance.'}
              {rounding === 'round-up' && 'Always rounds up to the next .99 ending.'}
              {rounding === 'nearest-x9' && 'Closest price ending in 9 (4.23 to 4.19, 4.26 to 4.29).'}
              {rounding === 'round-up-x9' && 'Always rounds up to the next price ending in 9 (4.23 to 4.29).'}
              {rounding === 'none' && 'Use the calculated value as-is.'}
            </p>
          </div>

          {/* Preserve Existing Subscriber Prices */}
          <div className="space-y-3">
            <label className="flex items-center gap-2 cursor-default">
              <Checkbox checked disabled />
              <span className="text-sm font-medium text-muted-foreground">Preserve existing subscriber prices</span>
            </label>
            <p className="text-xs text-muted-foreground ml-6">
              Google Play always preserves prices for existing subscribers. Price updates only apply to new subscribers.
            </p>
          </div>

          <RegionCurrencyNotice prices={normalizedPrices} currencies={liveCurrencies}>
            <p className="mt-2">
              The preview prices {currencyChanges.map((c) => c.region).join(', ')} in the new currency from the base price. Keep{' '}
              {currencyChanges.length === 1 ? 'it' : 'them'} selected: Google Play refuses this update while any is still in the old currency.
            </p>
          </RegionCurrencyNotice>

          {/* Preview Table */}
          {previewPrices.length > 0 && (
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
                      previewPrices.forEach((calculated) => {
                        if (calculated.error) return;
                        const current = getCurrentPrice(calculated.regionCode);
                        const currentNum = current ? moneyToNumber(current) : 0;
                        const targetNum = moneyToNumber(calculated.price);
                        const change = calculatePriceChange(currentNum, targetNum);
                        const isDifferent = !current || Math.abs(change) >= 0.5;
                        if (isDifferent) next.add(calculated.regionCode);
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
                <ScrollArea className="h-72">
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
                            New {getSortIcon('new')}
                          </div>
                        </TableHead>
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

                        return (
                          <TableRow 
                            key={calculated.regionCode}
                            className={!isSelected ? 'opacity-50' : ''}
                          >
                            <TableCell>
                              <Checkbox
                                checked={isSelected && !calculated.error}
                                disabled={!!calculated.error}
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
                              {calculated.countryName}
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
                                    Relative to US: {calculated.multiplier.toFixed(2)}×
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
                                  </div>
                                </TooltipContent>
                              </Tooltip>
                              )}
                              <RegionPriceWarnings warnings={[...priceWarnings(calculated), ...playPriceRangeWarnings(calculated)]} />
                              {localTaxDetail(calculated) && <p className="mt-1 text-xs font-normal text-muted-foreground">{localTaxDetail(calculated)}</p>}
                            </TableCell>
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
          )}
        </div>
        </div>

        <DialogFooter className="flex-shrink-0 border-t pt-4 gap-2 sm:gap-2">
          <Button variant="outline" onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          <Button
            onClick={handleApplyClick}
            disabled={selectedRegions.size === 0 || isApplying || localTax.pending}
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
          context={`${subscription.productId} · ${basePlan.basePlanId}`}
          changes={(updateSummary?.changing ?? []).map((item) => ({
            id: item.regionCode,
            label: item.name,
            before: item.old,
            after: item.new,
            beforeAmount: item.oldAmount,
            afterAmount: item.newAmount,
            note: changedTo.has(item.regionCode) ? `Currency change: billing now in ${changedTo.get(item.regionCode)}` : customPrices?.fillNote(item.regionCode),
            detail: localTaxDetail(previewPrices.find((p) => p.regionCode === item.regionCode)),
            ...(storePrices.column.on ? { store: storeCell(item.regionCode, updateSummary?.snapshot.prices[item.regionCode]) } : {}),
          }))}
          storePrice={storePrices.column}
          unchangedCount={updateSummary?.staying.length}
          note="Google Play keeps existing subscribers on their current price. New prices apply to new subscribers."
          warning={reviewStale ? STALE_REVIEW_MESSAGE : undefined}
          planSubject={`${subscription.productId}-${basePlan.basePlanId}`}
          applying={isApplying}
          applyDisabled={reviewStale}
          onApply={executeApply}
        />
      </DialogContent>
    </Dialog>
  );
}
