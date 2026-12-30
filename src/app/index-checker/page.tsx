'use client';

import { pppSourceLabel } from '@/components/pricing/ppp-source';
import { ReferenceDataBadges, referenceDataFor } from '@/components/pricing/reference-data-badges';
import { useEffect, useMemo, useState } from 'react';
import { SiteHeader } from '@/components/site/site-header';
import { SiteFooter } from '@/components/site/site-footer';
import { AlertTriangle, ArrowUpDown, ChevronUp, ChevronDown, Hamburger, Globe, RefreshCw, ShoppingBasket, Tv } from 'lucide-react';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from '@/components/ui/tooltip';
import { Badge } from '@/components/ui/badge';
import { ScrollArea } from '@/components/ui/scroll-area';
import {
  calculateBulkPrices,
  getAllRegionCodes,
  type DynamicPPPData,
  type DynamicExchangeRates,
  type FreshnessEntry,
} from '@/lib/pricing';
import { GOOGLE_PLAY_REGIONS, formatMoney } from '@/lib/google-play/types';
import { getCurrencySymbol } from '@/lib/utils/currency';

interface PPPApiResponse {
  success: boolean;
  data: DynamicPPPData;
  metadata?: PPPMetadata;
}

interface PPPMetadata {
  exchangeRatesSource?: 'live' | 'fallback';
  exchangeRatesSnapshotDate?: string;
  warning?: string;
  freshness?: FreshnessEntry[];
  pppStaleness?: { mode: string; maxAgeYears: number; regions: Array<{ region: string; year: number; action: string }>; error?: string };
  /** Household consumption PPP (ppp-household): its stale regions, judged by the same policy */
  householdPpp?: { staleRegions: Array<{ region: string; year: number; action: string }> };
}

interface ExchangeRatesApiResponse {
  success: boolean;
  data: {
    base: string;
    rates: Record<string, number>;
    fetchedAt: string;
  };
}

type SortKey = 'region' | 'name' | 'currency' | 'multiplier' | 'price';
type SortDirection = 'asc' | 'desc' | null;

export default function IndexCheckerPage() {
  const [strategy, setStrategy] = useState<'ppp' | 'ppp-household' | 'bigmac' | 'netflix'>('ppp');
  const [baseRegion, setBaseRegion] = useState<string>('US');
  const [baseAmount, setBaseAmount] = useState<string>('49.99');
  const [pppData, setPppData] = useState<DynamicPPPData | null>(null);
  const [pppMetadata, setPppMetadata] = useState<PPPMetadata | null>(null);
  const [exchangeRates, setExchangeRates] = useState<DynamicExchangeRates | null>(null);
  const [loading, setLoading] = useState(true);
  const [sortConfig, setSortConfig] = useState<{ key: SortKey; direction: SortDirection }>({
    key: 'name',
    direction: 'asc',
  });

  useEffect(() => {
    let cancelled = false;
    Promise.all([
      fetch('/api/ppp').then((r) => r.json() as Promise<PPPApiResponse>),
      fetch('/api/exchange-rates').then((r) => r.json() as Promise<ExchangeRatesApiResponse>),
    ])
      .then(([ppp, rates]) => {
        if (cancelled) return;
        if (ppp.success) {
          setPppData(ppp.data);
          if (ppp.metadata) setPppMetadata(ppp.metadata);
        }
        if (rates.success) {
          setExchangeRates({
            base: rates.data.base,
            rates: rates.data.rates,
            fetchedAt: rates.data.fetchedAt,
          });
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const baseCurrency = useMemo(
    () => GOOGLE_PLAY_REGIONS.find((r) => r.code === baseRegion)?.currency || 'USD',
    [baseRegion]
  );

  const baseAmountNum = parseFloat(baseAmount) || 0;

  const calculations = useMemo(() => {
    if (baseAmountNum <= 0) return [];
    const allRegions = getAllRegionCodes();
    return calculateBulkPrices(
      baseAmountNum,
      allRegions,
      strategy,
      'none',
      undefined,
      pppData ?? undefined,
      undefined,
      exchangeRates ?? undefined,
      baseCurrency,
      baseRegion
    ).map((calc) => {
      const region = GOOGLE_PLAY_REGIONS.find((r) => r.code === calc.regionCode);
      return {
        ...calc,
        countryName: region?.name || calc.regionCode,
      };
    });
  }, [baseAmountNum, strategy, pppData, exchangeRates, baseCurrency, baseRegion]);

  const sortedCalculations = useMemo(() => {
    if (!sortConfig.direction) return calculations;
    const items = [...calculations];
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
        case 'price':
          aValue = a.rawPrice;
          bValue = b.rawPrice;
          break;
        default:
          return 0;
      }
      if (aValue < bValue) return sortConfig.direction === 'asc' ? -1 : 1;
      if (aValue > bValue) return sortConfig.direction === 'asc' ? 1 : -1;
      return 0;
    });
    return items;
  }, [calculations, sortConfig]);

  const requestSort = (key: SortKey) => {
    let direction: SortDirection = 'asc';
    if (sortConfig.key === key && sortConfig.direction === 'asc') direction = 'desc';
    else if (sortConfig.key === key && sortConfig.direction === 'desc') direction = null;
    setSortConfig({ key, direction });
  };

  const sortIcon = (key: SortKey) => {
    if (sortConfig.key !== key || !sortConfig.direction) {
      return <ArrowUpDown className="ml-1 h-3 w-3 inline text-muted-foreground" />;
    }
    return sortConfig.direction === 'asc' ? (
      <ChevronUp className="ml-1 h-3 w-3 inline" />
    ) : (
      <ChevronDown className="ml-1 h-3 w-3 inline" />
    );
  };

  return (
    <div className="min-h-screen bg-background">
      <SiteHeader current="index-checker" />
      <main className="mx-auto max-w-6xl px-4 py-10 sm:px-8 sm:py-14">
        <div className="mb-8">
          <h1 className="text-[32px] leading-tight font-extrabold tracking-[-0.02em] sm:text-4xl">Index checker</h1>
          <p className="mt-3 max-w-2xl text-[17px] leading-relaxed text-soft">
            Calculate equivalent prices across countries using PPP (IMF World Economic Outlook, else World Bank), household consumption PPP (World Bank), Big Mac Index, or Netflix Index data.
          </p>
        </div>

        {pppMetadata?.warning && (
          <div
            role="status"
            className="mb-6 rounded-xl border border-warn-border bg-warn px-4 py-3 text-sm text-warn-foreground"
          >
            <strong className="font-medium">Heads up: </strong>
            {pppMetadata.warning}
          </div>
        )}

        {pppMetadata?.freshness && (
          <div className="mb-6 space-y-1">
            <ReferenceDataBadges entries={pppMetadata.freshness} only={referenceDataFor(strategy)} />
            {strategy === 'ppp' && pppMetadata.pppStaleness && pppMetadata.pppStaleness.regions.length > 0 && (
              <p className="text-xs text-muted-foreground">
                {pppMetadata.pppStaleness.regions.length} countries have PPP data older than {pppMetadata.pppStaleness.maxAgeYears} years:{' '}
                {pppMetadata.pppStaleness.mode === 'inflate' ? 'carried forward by consumer price inflation where available, ' : ''}
                otherwise used as they are, so check those prices ({pppMetadata.pppStaleness.regions.map((r) => `${r.region} ${r.year}`).join(', ')}).
              </p>
            )}
            {strategy === 'ppp-household' && pppMetadata.pppStaleness && pppMetadata.householdPpp && pppMetadata.householdPpp.staleRegions.length > 0 && (
              <p className="text-xs text-muted-foreground">
                {pppMetadata.householdPpp.staleRegions.length} countries have household PPP data older than {pppMetadata.pppStaleness.maxAgeYears} years:{' '}
                {pppMetadata.pppStaleness.mode === 'inflate' ? 'carried forward by consumer price inflation where available, ' : ''}
                otherwise used as they are, so check those prices ({pppMetadata.householdPpp.staleRegions.map((r) => `${r.region} ${r.year}`).join(', ')}).
              </p>
            )}
          </div>
        )}

        <div className="mb-6 grid grid-cols-1 gap-4 lg:grid-cols-[minmax(0,1.6fr)_minmax(0,1fr)_minmax(0,1fr)]">
          {/* Strategy */}
          <div className="space-y-2" role="radiogroup" aria-labelledby="index-label">
            <Label id="index-label">Index</Label>
            <div className="flex flex-wrap gap-2">
              <label
                className={`flex h-10 items-center gap-2 whitespace-nowrap px-3.5 rounded-full border cursor-pointer transition-colors has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-offset-2 has-[:focus-visible]:outline-ring ${
                  strategy === 'ppp' ? 'border-primary bg-accent text-accent-foreground font-semibold' : 'bg-card hover:bg-muted/50'
                }`}
              >
                <input
                  type="radio"
                  name="strategy"
                  value="ppp"
                  checked={strategy === 'ppp'}
                  onChange={() => setStrategy('ppp')}
                  className="sr-only"
                />
                <Globe className="h-4 w-4" aria-hidden="true" />
                <span className="text-sm">PPP (IMF / World Bank)</span>
              </label>
              <label
                className={`flex h-10 items-center gap-2 whitespace-nowrap px-3.5 rounded-full border cursor-pointer transition-colors has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-offset-2 has-[:focus-visible]:outline-ring ${
                  strategy === 'ppp-household' ? 'border-primary bg-accent text-accent-foreground font-semibold' : 'bg-card hover:bg-muted/50'
                }`}
              >
                <input
                  type="radio"
                  name="strategy"
                  value="ppp-household"
                  checked={strategy === 'ppp-household'}
                  onChange={() => setStrategy('ppp-household')}
                  className="sr-only"
                />
                <ShoppingBasket className="h-4 w-4" aria-hidden="true" />
                <span className="text-sm">Household PPP (World Bank)</span>
              </label>
              <label
                className={`flex h-10 items-center gap-2 whitespace-nowrap px-3.5 rounded-full border cursor-pointer transition-colors has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-offset-2 has-[:focus-visible]:outline-ring ${
                  strategy === 'bigmac' ? 'border-primary bg-accent text-accent-foreground font-semibold' : 'bg-card hover:bg-muted/50'
                }`}
              >
                <input
                  type="radio"
                  name="strategy"
                  value="bigmac"
                  checked={strategy === 'bigmac'}
                  onChange={() => setStrategy('bigmac')}
                  className="sr-only"
                />
                <Hamburger className="h-4 w-4" aria-hidden="true" />
                <span className="text-sm">Big Mac Index</span>
              </label>
              <label
                className={`flex h-10 items-center gap-2 whitespace-nowrap px-3.5 rounded-full border cursor-pointer transition-colors has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-offset-2 has-[:focus-visible]:outline-ring ${
                  strategy === 'netflix' ? 'border-primary bg-accent text-accent-foreground font-semibold' : 'bg-card hover:bg-muted/50'
                }`}
              >
                <input
                  type="radio"
                  name="strategy"
                  value="netflix"
                  checked={strategy === 'netflix'}
                  onChange={() => setStrategy('netflix')}
                  className="sr-only"
                />
                <Tv className="h-4 w-4" aria-hidden="true" />
                <span className="text-sm">Netflix Index</span>
              </label>
            </div>
          </div>

          {/* Base region */}
          <div className="space-y-2">
            <Label htmlFor="base-region">Base Country / Region</Label>
            <Select value={baseRegion} onValueChange={setBaseRegion}>
              <SelectTrigger id="base-region">
                <SelectValue placeholder="Select region" />
              </SelectTrigger>
              <SelectContent>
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

          {/* Base amount */}
          <div className="space-y-2">
            <Label htmlFor="base-amount">Base Amount ({baseCurrency})</Label>
            <div className="relative">
              <span className="absolute left-3 top-1/2 -translate-y-1/2 text-sm text-muted-foreground">
                {getCurrencySymbol(baseCurrency)}
              </span>
              <Input
                id="base-amount"
                type="number"
                step="0.01"
                min="0"
                placeholder="49.99"
                value={baseAmount}
                onChange={(e) => setBaseAmount(e.target.value)}
                className="pl-9"
              />
            </div>
          </div>
        </div>

        {loading ? (
          <div className="flex items-center gap-2 text-sm text-muted-foreground py-8 justify-center">
            <RefreshCw className="h-4 w-4 animate-spin" />
            Loading PPP and exchange-rate data…
          </div>
        ) : baseAmountNum <= 0 ? (
          <div className="text-center text-sm text-muted-foreground py-8">
            Enter a base amount to see equivalent prices.
          </div>
        ) : (
          <div className="overflow-hidden rounded-2xl border bg-card">
            <ScrollArea className="h-[60vh]">
              <TooltipProvider delayDuration={100}>
                <Table>
                  <TableHeader className="sticky top-0 z-10 bg-card shadow-sm">
                    <TableRow>
                      <TableHead className="w-20"
                        aria-sort={sortConfig.key === 'region' && sortConfig.direction ? (sortConfig.direction === 'asc' ? 'ascending' : 'descending') : 'none'}
                      >
                        <button type="button" onClick={() => requestSort('region')} className="inline-flex items-center rounded-md hover:text-foreground">
                          Region {sortIcon('region')}
                        </button>
                      </TableHead>
                      <TableHead
                        aria-sort={sortConfig.key === 'name' && sortConfig.direction ? (sortConfig.direction === 'asc' ? 'ascending' : 'descending') : 'none'}
                      >
                        <button type="button" onClick={() => requestSort('name')} className="inline-flex items-center rounded-md hover:text-foreground">
                          Country {sortIcon('name')}
                        </button>
                      </TableHead>
                      <TableHead
                        aria-sort={sortConfig.key === 'currency' && sortConfig.direction ? (sortConfig.direction === 'asc' ? 'ascending' : 'descending') : 'none'}
                      >
                        <button type="button" onClick={() => requestSort('currency')} className="inline-flex items-center rounded-md hover:text-foreground">
                          Currency {sortIcon('currency')}
                        </button>
                      </TableHead>
                      <TableHead className="text-right"
                        aria-sort={sortConfig.key === 'multiplier' && sortConfig.direction ? (sortConfig.direction === 'asc' ? 'ascending' : 'descending') : 'none'}
                      >
                        <button type="button" onClick={() => requestSort('multiplier')} className="inline-flex items-center rounded-md hover:text-foreground justify-end w-full">
                          Multiplier {sortIcon('multiplier')}
                        </button>
                      </TableHead>
                      <TableHead className="text-right"
                        aria-sort={sortConfig.key === 'price' && sortConfig.direction ? (sortConfig.direction === 'asc' ? 'ascending' : 'descending') : 'none'}
                      >
                        <button type="button" onClick={() => requestSort('price')} className="inline-flex items-center rounded-md hover:text-foreground justify-end w-full">
                          Calculated Price {sortIcon('price')}
                        </button>
                      </TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {sortedCalculations.map((calc) => (
                      <TableRow key={calc.regionCode}>
                        <TableCell>
                          <Badge variant="outline">{calc.regionCode}</Badge>
                        </TableCell>
                        <TableCell className="text-sm">{calc.countryName}</TableCell>
                        <TableCell className="text-sm text-muted-foreground">
                          {calc.currencyCode}
                        </TableCell>
                        <TableCell className="text-right font-mono text-sm">
                          <Tooltip>
                            <TooltipTrigger asChild>
                              <span
                                className={
                                  calc.multiplier < 1
                                    ? 'text-success-foreground cursor-help'
                                    : calc.multiplier > 1
                                      ? 'text-change cursor-help'
                                      : 'text-muted-foreground cursor-help'
                                }
                              >
                                {calc.error ? '-' : `${calc.multiplier.toFixed(2)}×`}
                              </span>
                            </TooltipTrigger>
                            <TooltipContent side="top">
                              <p className="text-xs">
                                {pppSourceLabel(calc.multiplierSource, pppData?.[calc.regionCode], strategy)}
                                {calc.multiplierSource === 'big-mac' && 'Big Mac Index'}
                                {calc.multiplierSource === 'netflix' && 'Netflix Price Index'}
                                {calc.multiplierSource === 'static' && 'Static fallback data'}
                                {calc.multiplierSource === 'direct' && 'Direct conversion (1:1)'}
                                {calc.multiplierSource === 'custom' && 'Custom multiplier'}
                              </p>
                              <p className="text-xs text-muted-foreground">
                                Relative to {baseRegion}: {calc.multiplier.toFixed(4)}×
                              </p>
                              {strategy === 'ppp' && pppData?.[calc.regionCode]?.pppYear !== undefined && (
                                <p className={`text-xs ${pppData[calc.regionCode].pppStale ? 'text-change' : 'text-muted-foreground'}`}>
                                  PPP data year {pppData[calc.regionCode].pppYear}
                                  {pppData[calc.regionCode].source === 'imf-weo' ? ' (IMF WEO)' : pppData[calc.regionCode].source === 'world-bank' ? ' (World Bank)' : ' (static index used)'}
                                  {pppData[calc.regionCode].pppStale ? ' (stale: see the note above the table)' : ''}
                                </p>
                              )}
                              {strategy === 'ppp-household' && pppData?.[calc.regionCode]?.household?.pppYear !== undefined && (
                                <p className={`text-xs ${pppData[calc.regionCode].household!.pppStale ? 'text-change' : 'text-muted-foreground'}`}>
                                  Household PPP data year {pppData[calc.regionCode].household!.pppYear}
                                  {pppData[calc.regionCode].household!.source === 'world-bank' ? ' (World Bank)' : ' (static index used)'}
                                  {pppData[calc.regionCode].household!.pppStale ? ' (stale: see the note above the table)' : ''}
                                </p>
                              )}
                            </TooltipContent>
                          </Tooltip>
                        </TableCell>
                        <TableCell className="text-right font-mono font-medium">
                          {calc.error ? (
                            <Tooltip>
                              <TooltipTrigger asChild>
                                <span className="inline-flex items-center gap-1 text-xs text-destructive cursor-help">
                                  <AlertTriangle className="h-3 w-3" />
                                  Needs a manual price
                                </span>
                              </TooltipTrigger>
                              <TooltipContent side="top">
                                <p className="text-xs">{calc.errorMessage}</p>
                              </TooltipContent>
                            </Tooltip>
                          ) : (
                            formatMoney(calc.price)
                          )}
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </TooltipProvider>
            </ScrollArea>
          </div>
        )}

        <div className="text-xs text-muted-foreground mt-4">
          PPP data source: IMF World Economic Outlook implied PPP conversion rate (PPPEX, current-year estimate); where the IMF has no figure, World Bank Open Data (PA.NUS.PPP); else the built-in index. Big Mac Index source: The Economist. Netflix Index source: tompec/netflix-prices (CC-BY-4.0).
          Calculations are estimates — actual store pricing may apply rounding, tier snapping, or local rules
          that this tool does not.
        </div>
      </main>
      <SiteFooter />
    </div>
  );
}
