'use client';

import { useState, useMemo } from 'react';
import { Loader2, CheckCircle2, XCircle, AlertTriangle } from 'lucide-react';
import { toast } from 'sonner';
import { useForm, useWatch } from 'react-hook-form';
import { zodResolver } from '@hookform/resolvers/zod';
import { z } from 'zod';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Checkbox } from '@/components/ui/checkbox';
import { Badge } from '@/components/ui/badge';
import { ScrollArea } from '@/components/ui/scroll-area';
import {
  Form,
  FormControl,
  FormDescription,
  FormField,
  FormItem,
  FormLabel,
  FormMessage,
} from '@/components/ui/form';
import { GOOGLE_PLAY_REGIONS } from '@/lib/google-play/types';
import { cn } from '@/lib/utils';
import { ReviewDialog, type ReviewChange } from './review-dialog';
import { bulkPriceRangeLines } from './play-price-range';
import { apiFetch } from '@/lib/web/client';
import { currencyChangeLines } from './region-currency';
import { bulkItemKey, bulkWriteOutcome, changedSinceReview, reviewContext, reviewRequestItems, reviewRowId } from './bulk-outcome';
import { amountInCurrency } from '@/lib/pricing/rounding';
import { FIXED_CONVERSION_ROUNDINGS, type FixedConversionRounding } from '@/lib/pricing/convert-fixed';

const bulkUpdateFormSchema = z
  .object({
    operationType: z.enum(['percentage', 'fixed', 'round']),
    value: z.number().optional(),
    currency: z.string().optional(),
    roundTo: z.number().min(0).max(0.99).optional(),
    /** Fixed: how an amount converted into another billing currency is rounded */
    rounding: z.enum(FIXED_CONVERSION_ROUNDINGS).optional(),
    targetRegions: z.array(z.string()).min(1, 'Select at least one region'),
  })
  .superRefine((data, ctx) => {
    if (data.operationType === 'fixed') {
      if (data.value === undefined || data.value < 0) ctx.addIssue({ code: 'custom', path: ['value'], message: 'Enter a price of 0 or more' });
      if (!/^[A-Z]{3}$/.test(data.currency ?? '')) ctx.addIssue({ code: 'custom', path: ['currency'], message: 'Enter a currency code, e.g. USD' });
      // The server refuses these too: more decimals than the currency has is never rounded
      else if (data.value !== undefined && data.value >= 0) {
        const fixed = amountInCurrency(data.value, data.currency ?? '');
        if ('error' in fixed) ctx.addIssue({ code: 'custom', path: ['value'], message: fixed.error });
      }
    }
  });

type BulkUpdateFormData = z.infer<typeof bulkUpdateFormSchema>;

interface BulkUpdateResult {
  id: string;
  basePlanId?: string;
  success: boolean;
  error?: string;
  /** Held back, nothing written: its prices changed since the review (previewed again) */
  needsReview?: boolean;
  changes?: Array<{
    regionCode: string;
    oldPrice: string;
    newPrice: string;
  }>;
  skippedRegions?: Array<{ regionCode: string; reason: string }>;
  /** Regions changed with a note on the new price: raised to Google Play's minimum, above its listed maximum, or converted into a new billing currency */
  warnings?: Array<{ regionCode: string; code: string; message: string }>;
  /** Regions Google Play moved to a new billing currency; `priced` when this update prices them in it */
  currencyChanges?: Array<{ regionCode: string; billedIn: string; storedPrice: string; priced: boolean }>;
}

/** Items or base plans the route dropped because the request already covers them */
interface BulkDuplicate {
  type: 'product' | 'subscription';
  id: string;
  basePlanId?: string;
  reason: 'REPEATED_ITEM' | 'BASE_PLAN_COVERED';
}

interface BulkRequestBody {
  /** basePlanId only when a held-back base plan is previewed again */
  items: Array<{ type: 'product' | 'subscription'; id: string; basePlanId?: string }>;
  operation: { type: BulkUpdateFormData['operationType']; value?: number; currency?: string; roundTo?: number; rounding?: FixedConversionRounding };
  targetRegions: string[];
  /** The preview's exchange rates (fixed prices converted into other currencies), sent back with the write */
  exchangeRatesUsed?: Record<string, string>;
}

/** A write converts with the preview's rates only (RATES_CHANGED otherwise): keep them with the request */
function withPreviewRates(request: BulkRequestBody, preview: { exchangeRates?: { used?: unknown } }): BulkRequestBody {
  const ratesUsed = preview.exchangeRates?.used;
  return { ...request, ...(ratesUsed && typeof ratesUsed === 'object' ? { exchangeRatesUsed: ratesUsed as Record<string, string> } : {}) };
}

/** The preview's current prices, which the update is confirmed against: an item whose prices changed since is held back and reviewed again */
function expectedPricesFrom(preview: BulkUpdateResult[]): Record<string, Record<string, string>> {
  const expected: Record<string, Record<string, string>> = {};
  for (const r of preview) {
    if (!r.success || !r.changes?.length) continue;
    expected[bulkItemKey(r)] = Object.fromEntries(r.changes.map((c) => [c.regionCode, c.oldPrice]));
  }
  return expected;
}

/** "USD 9.99" -> { currency: "USD", amount: 9.99 } (the route's exact "<currency> <decimal>" form) */
function splitPrice(price: string): { currency: string; amount: number } | null {
  const m = /^([A-Z]{3}) (-?\d+(?:\.\d+)?)$/.exec(price.trim());
  return m ? { currency: m[1], amount: Number(m[2]) } : null;
}

/** Every previewed region change, one review row each; `marks` tags rows that changed since the last review */
function reviewChangesFrom(preview: BulkUpdateResult[], marks?: Map<string, string>): ReviewChange[] {
  return preview.flatMap((r) =>
    r.success
      ? (r.changes ?? []).map((c) => {
          const before = splitPrice(c.oldPrice);
          const after = splitPrice(c.newPrice);
          const same = before && after && before.currency === after.currency;
          const id = reviewRowId(r, c.regionCode);
          const mark = marks?.get(id);
          return {
            id,
            label: `${r.id}${r.basePlanId ? ` · ${r.basePlanId}` : ''} · ${c.regionCode}`,
            before: c.oldPrice,
            after: c.newPrice,
            beforeAmount: same ? before.amount : null,
            afterAmount: same ? after.amount : null,
            ...(mark ? { note: mark } : {}),
          };
        })
      : []
  );
}

const itemLabel = (r: { id: string; basePlanId?: string }) => (r.basePlanId ? `${r.id} / ${r.basePlanId}` : r.id);

function DuplicatesNote({ duplicates }: { duplicates: BulkDuplicate[] }) {
  return (
    <p className="mb-2 text-sm text-muted-foreground">
      Left out as already covered by this update:{' '}
      {duplicates.map((d) => `${itemLabel(d)} (${d.reason === 'REPEATED_ITEM' ? 'selected twice' : 'base plan already updated'})`).join(', ')}.
    </p>
  );
}

function PreviewWarnings({
  failures,
  skippedRegions,
  duplicates,
  currencyChanges,
  rangeLines,
}: {
  failures: BulkUpdateResult[];
  skippedRegions: number;
  duplicates: BulkDuplicate[];
  currencyChanges: string[];
  rangeLines: string[];
}) {
  return (
    <div className="space-y-1">
      {rangeLines.length > 0 && (
        <div>
          <p>Notes on new prices (currency conversions, Google Play&apos;s published price ranges):</p>
          <ul className="mt-1 text-xs">
            {rangeLines.map((line) => (
              <li key={line}>{line}</li>
            ))}
          </ul>
        </div>
      )}
      {currencyChanges.length > 0 && (
        <div>
          <p>
            Google Play changed the billing currency of a region. This update converts its price into the new currency at the rate shown, then
            applies the change:
          </p>
          <ul className="mt-1 font-mono text-xs">
            {currencyChanges.map((line) => (
              <li key={line}>{line}</li>
            ))}
          </ul>
        </div>
      )}
      {failures.length > 0 && (
        <p>
          {failures.length} {failures.length === 1 ? 'item' : 'items'} can&apos;t be changed and will be left alone:{' '}
          {failures
            .map((f) => `${itemLabel(f)} (${f.currencyChanges?.some((c) => !c.priced) ? 'billing currency changed, see above' : f.error ?? 'failed'})`)
            .join('; ')}
          .
        </p>
      )}
      {skippedRegions > 0 && (
        <p>
          {skippedRegions} target {skippedRegions === 1 ? 'region is' : 'regions are'} skipped (no current price, or its billing currency
          changed).
        </p>
      )}
      {duplicates.length > 0 && <p>{duplicates.length} repeated {duplicates.length === 1 ? 'selection is' : 'selections are'} applied once.</p>}
    </div>
  );
}

interface BulkUpdateModalProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  type: 'product' | 'subscription';
  selectedIds: string[];
  onSuccess: () => void;
}

export function BulkUpdateModal({
  open,
  onOpenChange,
  type,
  selectedIds,
  onSuccess,
}: BulkUpdateModalProps) {
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [results, setResults] = useState<BulkUpdateResult[] | null>(null);
  // Step 1 result: what the update would do (nothing written yet), and the request it came from
  // `marks`: in a second review, the rows whose price changed since the first
  const [preview, setPreview] = useState<{ request: BulkRequestBody; results: BulkUpdateResult[]; duplicates: BulkDuplicate[]; marks?: Map<string, string> } | null>(null);
  const [duplicates, setDuplicates] = useState<BulkDuplicate[]>([]);
  // Results of the writes so far while held-back items are reviewed again (the held-back ones included, until written)
  // How many items the update was started for: the page clears its selection after a write
  const [startedWith, setStartedWith] = useState<number | null>(null);
  const [written, setWritten] = useState<{ results: BulkUpdateResult[]; duplicates: BulkDuplicate[] } | null>(null);

  const form = useForm<BulkUpdateFormData>({
    resolver: zodResolver(bulkUpdateFormSchema),
    defaultValues: {
      operationType: 'percentage',
      value: 10,
      currency: 'USD',
      roundTo: 0.99,
      rounding: 'nearest-99',
      targetRegions: [],
    },
  });

  const operationType = useWatch({ control: form.control, name: 'operationType' });

  const allRegions = useMemo(
    () => GOOGLE_PLAY_REGIONS.map((r) => r.code),
    []
  );

  const handleSelectAllRegions = () => {
    const currentRegions = form.getValues('targetRegions');
    if (currentRegions.length === allRegions.length) {
      form.setValue('targetRegions', []);
    } else {
      form.setValue('targetRegions', allRegions);
    }
  };

  const postBulk = async (body: BulkRequestBody & { dryRun?: boolean; expectedPrices?: Record<string, Record<string, string>> }) => {
    const response = await apiFetch('/api/bulk', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || 'Bulk update failed');
    return result;
  };

  // Step 1: preview. Nothing is written.
  const handlePreview = async (data: BulkUpdateFormData) => {
    setIsSubmitting(true);
    setResults(null);
    setPreview(null);
    setWritten(null);
    setStartedWith(selectedIds.length);
    try {
      const request: BulkRequestBody = {
        // No basePlanId: /api/bulk expands each subscription to all of its
        // base plans and returns one result per base plan
        items: selectedIds.map((id) => ({ type, id })),
        operation: {
          type: data.operationType,
          value: data.operationType === 'round' ? undefined : data.value,
          currency: data.operationType === 'fixed' ? data.currency?.trim().toUpperCase() : undefined,
          roundTo: data.operationType === 'round' ? data.roundTo : undefined,
          rounding: data.operationType === 'fixed' ? data.rounding : undefined,
        },
        targetRegions: data.targetRegions,
      };
      const result = await postBulk({ ...request, dryRun: true });
      setPreview({
        request: withPreviewRates(request, result),
        results: result.results,
        duplicates: result.duplicates ?? [],
      });
    } catch (error) {
      toast.error(error instanceof Error ? error.message : 'Preview failed');
    } finally {
      setIsSubmitting(false);
    }
  };

  // Step 2: apply what the preview showed, confirmed against its current prices.
  // Items whose prices changed since are held back by the route (nothing
  // written): they are previewed again and the review opens once more, with
  // the changed regions marked; nothing is dropped.
  const handleApply = async () => {
    if (!preview) return;
    setIsSubmitting(true);
    try {
      const reviewed = expectedPricesFrom(preview.results);
      const response = await apiFetch('/api/bulk', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...preview.request, expectedPrices: reviewed }),
      });
      // Subscription results are per base plan. A token Google refused partway
      // (401 STORE_REFUSED_TOKEN) still carries what was written before it.
      const outcome = bulkWriteOutcome<BulkUpdateResult, BulkDuplicate>(
        response.status,
        await response.json(),
        type === 'product' ? 'item' : 'base plan'
      );
      if ('error' in outcome) throw new Error(outcome.error);

      // This write's results replace the held-back ones of the write before
      const all = {
        results: [...(written?.results.filter((r) => !r.needsReview) ?? []), ...outcome.results],
        duplicates: written?.duplicates.length ? written.duplicates : outcome.duplicates,
      };
      toast[outcome.level](outcome.message);
      if (outcome.refresh) onSuccess();

      if (outcome.review.length > 0) {
        // The earlier preview's rates don't carry over: the new preview's are the ones reviewed
        const { exchangeRatesUsed: _earlier, ...rest } = preview.request;
        void _earlier;
        const request = { ...rest, items: reviewRequestItems(outcome.review, type) };
        setWritten(all);
        try {
          const again = await postBulk({ ...request, dryRun: true });
          setPreview({ request: withPreviewRates(request, again), results: again.results, duplicates: [], marks: changedSinceReview(again.results, reviewed) });
          return;
        } catch (error) {
          // The new preview failed: show what was written, the held-back items as not written
          toast.error(error instanceof Error ? error.message : 'Preview failed');
        }
      }

      setPreview(null);
      setWritten(null);
      setResults(all.results);
      setDuplicates(all.duplicates);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : 'Bulk update failed');
    } finally {
      setIsSubmitting(false);
    }
  };

  const reviewChanges = useMemo(() => (preview ? reviewChangesFrom(preview.results, preview.marks) : []), [preview]);
  const changedSinceLast = preview?.marks?.size ?? 0;

  // Closing the review: after an earlier write, show what it did (held-back items as not written)
  const closeReview = () => {
    if (written) {
      setResults(written.results);
      setDuplicates(written.duplicates);
      setWritten(null);
    }
    setPreview(null);
  };
  const previewFailures = preview?.results.filter((r) => !r.success) ?? [];
  const previewSkippedRegions = preview?.results.reduce((n, r) => n + (r.skippedRegions?.length ?? 0), 0) ?? 0;
  const previewCurrencyChanges = useMemo(() => (preview ? currencyChangeLines(preview.results) : []), [preview]);
  const previewRangeLines = useMemo(() => (preview ? bulkPriceRangeLines(preview.results) : []), [preview]);
  const fixedCurrency = preview?.request.operation.type === 'fixed' ? preview.request.operation.currency : undefined;

  const handleClose = () => {
    setResults(null);
    setPreview(null);
    setWritten(null);
    setStartedWith(null);
    setDuplicates([]);
    form.reset();
    onOpenChange(false);
  };

  return (
    <Dialog open={open} onOpenChange={handleClose}>
      <DialogContent className="max-w-2xl max-h-[90vh] overflow-hidden flex flex-col">
        <DialogHeader>
          <DialogTitle>Bulk Update Prices</DialogTitle>
          <DialogDescription>
            Update prices for {(results || written) && startedWith !== null ? startedWith : selectedIds.length} selected{' '}
            {type === 'product'
              ? 'products'
              : 'subscriptions (all base plans of each)'}
          </DialogDescription>
        </DialogHeader>

        {results ? (
          <div className="flex-1 overflow-hidden">
            {duplicates.length > 0 && <DuplicatesNote duplicates={duplicates} />}
            <ScrollArea className="h-[400px] pr-4">
              <div className="space-y-3">
                {results.map((result, index) => (
                  <div
                    key={`${result.id}-${result.basePlanId || index}`}
                    className={cn(
                      'rounded-xl border p-3',
                      result.success ? 'border-line bg-success/60' : 'border-destructive/40 bg-destructive/10'
                    )}
                  >
                    <div className="mb-2 flex items-center gap-2">
                      {result.success ? (
                        <CheckCircle2 className="h-4 w-4 text-success-foreground" aria-hidden="true" />
                      ) : (
                        <XCircle className="h-4 w-4 text-destructive" aria-hidden="true" />
                      )}
                      <span className="font-mono text-sm">{result.id}</span>
                      {result.basePlanId && (
                        <Badge variant="outline" className="text-xs">
                          {result.basePlanId}
                        </Badge>
                      )}
                      <span className="sr-only">{result.success ? 'updated' : 'failed'}</span>
                    </div>
                    {result.error && <p className="text-sm text-destructive">{result.error}</p>}
                    {result.skippedRegions && result.skippedRegions.length > 0 && (
                      <div className="mt-2 space-y-1">
                        {result.skippedRegions.map((skipped) => (
                          <div key={skipped.regionCode} className="flex items-center gap-2 text-xs text-warn-foreground">
                            <AlertTriangle className="h-3 w-3" aria-hidden="true" />
                            <Badge variant="warning">{skipped.regionCode}</Badge>
                            <span>Skipped: {skipped.reason}</span>
                          </div>
                        ))}
                      </div>
                    )}
                    {result.changes && result.changes.length > 0 && (
                      <div className="mt-2 space-y-1">
                        {result.changes.map((change) => (
                          <div key={change.regionCode} className="flex items-center gap-2 font-mono text-xs">
                            <Badge variant="outline">{change.regionCode}</Badge>
                            <span className="text-muted-foreground line-through">{change.oldPrice}</span>
                            <span className="text-success-foreground">{change.newPrice}</span>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                ))}
              </div>
            </ScrollArea>
          </div>
        ) : (
          <Form {...form}>
            <form
              onSubmit={form.handleSubmit(handlePreview)}
              className="space-y-4"
            >
              <FormField
                control={form.control}
                name="operationType"
                render={({ field }) => (
                  <FormItem>
                    <FormLabel>Operation Type</FormLabel>
                    <Select
                      onValueChange={field.onChange}
                      defaultValue={field.value}
                    >
                      <FormControl>
                        <SelectTrigger>
                          <SelectValue placeholder="Select operation" />
                        </SelectTrigger>
                      </FormControl>
                      <SelectContent>
                        <SelectItem value="percentage">
                          Percentage Change
                        </SelectItem>
                        <SelectItem value="fixed">Set Fixed Price</SelectItem>
                        <SelectItem value="round">Round to .99</SelectItem>
                      </SelectContent>
                    </Select>
                    <FormDescription>
                      {operationType === 'percentage' &&
                        'Increase or decrease prices by a percentage'}
                      {operationType === 'fixed' &&
                        'Set the selected prices to a fixed value, converted into each region\'s currency'}
                      {operationType === 'round' &&
                        'Round prices down to the nearest whole number plus decimal'}
                    </FormDescription>
                    <FormMessage />
                  </FormItem>
                )}
              />

              {operationType === 'percentage' && (
                <FormField
                  control={form.control}
                  name="value"
                  render={({ field }) => (
                    <FormItem>
                      <FormLabel>Percentage Change</FormLabel>
                      <FormControl>
                        <div className="flex items-center gap-2">
                          <Input
                            type="number"
                            step="0.1"
                            {...field}
                            className="w-32"
                          />
                          <span className="text-sm text-muted-foreground">
                            %
                          </span>
                        </div>
                      </FormControl>
                      <FormDescription>
                        Use positive values to increase, negative to decrease
                      </FormDescription>
                      <FormMessage />
                    </FormItem>
                  )}
                />
              )}

              {operationType === 'fixed' && (
                <FormField
                  control={form.control}
                  name="value"
                  render={({ field }) => (
                    <FormItem>
                      <FormLabel>Fixed Price</FormLabel>
                      <FormControl>
                        <Input
                          type="number"
                          step="0.01"
                          min="0"
                          {...field}
                          className="w-32"
                        />
                      </FormControl>
                      <FormDescription>
                        Regions billed in this currency get this price; others get it converted with the day&apos;s exchange rate (else Google Play&apos;s own conversion, else the built-in fallback rates)
                      </FormDescription>
                      <FormMessage />
                    </FormItem>
                  )}
                />
              )}

              {operationType === 'fixed' && (
                <FormField
                  control={form.control}
                  name="currency"
                  render={({ field }) => (
                    <FormItem>
                      <FormLabel>Currency</FormLabel>
                      <FormControl>
                        <Input {...field} value={field.value ?? ''} onChange={(e) => field.onChange(e.target.value.toUpperCase())} maxLength={3} className="w-24 font-mono" />
                      </FormControl>
                      <FormDescription>ISO 4217 code, e.g. USD.</FormDescription>
                      <FormMessage />
                    </FormItem>
                  )}
                />
              )}

              {operationType === 'fixed' && (
                <FormField
                  control={form.control}
                  name="rounding"
                  render={({ field }) => (
                    <FormItem>
                      <FormLabel>Rounding of converted prices</FormLabel>
                      <Select onValueChange={field.onChange} defaultValue={field.value}>
                        <FormControl>
                          <SelectTrigger className="w-56">
                            <SelectValue />
                          </SelectTrigger>
                        </FormControl>
                        <SelectContent>
                          <SelectItem value="nearest-99">Nearest price ending (.99)</SelectItem>
                          <SelectItem value="round-up">Up to a price ending (.99)</SelectItem>
                          <SelectItem value="nearest-x9">Nearest price ending in 9 (.x9)</SelectItem>
                          <SelectItem value="round-up-x9">Up to a price ending in 9 (.x9)</SelectItem>
                          <SelectItem value="none">None (currency&apos;s decimals only)</SelectItem>
                        </SelectContent>
                      </Select>
                      <FormDescription>Each converted region is listed with its rate in the review.</FormDescription>
                      <FormMessage />
                    </FormItem>
                  )}
                />
              )}

              {operationType === 'round' && (
                <FormField
                  control={form.control}
                  name="roundTo"
                  render={({ field }) => (
                    <FormItem>
                      <FormLabel>Round to Decimal</FormLabel>
                      <FormControl>
                        <div className="flex items-center gap-2">
                          <span className="text-sm text-muted-foreground">
                            X.
                          </span>
                          <Input
                            type="number"
                            step="0.01"
                            min="0"
                            max="0.99"
                            {...field}
                            className="w-24"
                          />
                        </div>
                      </FormControl>
                      <FormDescription>
                        Prices are rounded down to the nearest whole number plus
                        this decimal, so they never go up (e.g., $5.00 becomes
                        $4.99). Currencies without decimals (JPY, KRW, ...) round
                        down to a 9 / 90 ending instead.
                      </FormDescription>
                      <FormMessage />
                    </FormItem>
                  )}
                />
              )}

              <FormField
                control={form.control}
                name="targetRegions"
                render={({ field }) => (
                  <FormItem>
                    <div className="flex items-center justify-between">
                      <FormLabel>Target Regions</FormLabel>
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        onClick={handleSelectAllRegions}
                      >
                        {field.value.length === allRegions.length
                          ? 'Deselect All'
                          : 'Select All'}
                      </Button>
                    </div>
                    <FormControl>
                      <ScrollArea className="h-48 rounded-md border p-4">
                        <div className="grid grid-cols-2 gap-2">
                          {GOOGLE_PLAY_REGIONS.map((region) => (
                            <div
                              key={region.code}
                              className="flex items-center space-x-2"
                            >
                              <Checkbox
                                id={region.code}
                                checked={field.value.includes(region.code)}
                                onCheckedChange={(checked) => {
                                  if (checked) {
                                    field.onChange([
                                      ...field.value,
                                      region.code,
                                    ]);
                                  } else {
                                    field.onChange(
                                      field.value.filter(
                                        (v) => v !== region.code
                                      )
                                    );
                                  }
                                }}
                              />
                              <Label
                                htmlFor={region.code}
                                className="text-sm cursor-pointer"
                              >
                                {region.code} - {region.name}
                              </Label>
                            </div>
                          ))}
                        </div>
                      </ScrollArea>
                    </FormControl>
                    <FormDescription>
                      {field.value.length} regions selected
                    </FormDescription>
                    <FormMessage />
                  </FormItem>
                )}
              />
            </form>
          </Form>
        )}

        <DialogFooter>
          {results ? (
            <Button onClick={handleClose}>Close</Button>
          ) : (
            <>
              <Button variant="outline" onClick={handleClose}>
                Cancel
              </Button>
              <Button onClick={form.handleSubmit(handlePreview)} disabled={isSubmitting}>
                {isSubmitting && !preview ? (
                  <>
                    <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                    Previewing...
                  </>
                ) : (
                  'Preview changes'
                )}
              </Button>
            </>
          )}
        </DialogFooter>

        {/* Review step: the dry run's changes, applied only at the prices shown */}
        <ReviewDialog
          open={preview !== null}
          onOpenChange={(next) => {
            if (!next) closeReview();
          }}
          context={`${reviewContext(preview?.request.items ?? [], type)} · Google Play`}
          changes={reviewChanges}
          noun={{ one: 'region price', other: 'region prices' }}
          warning={
            written ||
            previewFailures.length > 0 ||
            previewSkippedRegions > 0 ||
            previewCurrencyChanges.length > 0 ||
            previewRangeLines.length > 0 ||
            (preview?.duplicates.length ?? 0) > 0 ? (
              <>
                {written && (
                  <p className="mb-1 font-semibold">
                    Prices changed in Google Play since your review
                    {changedSinceLast > 0 ? ` in ${changedSinceLast} ${changedSinceLast === 1 ? 'region (marked below)' : 'regions (marked below)'}` : ''}. Nothing
                    was written for these yet; the rest of the update is done. Check the new prices, then apply.
                  </p>
                )}
                <PreviewWarnings
                  failures={previewFailures}
                  skippedRegions={previewSkippedRegions}
                  duplicates={preview?.duplicates ?? []}
                  currencyChanges={previewCurrencyChanges}
                  rangeLines={previewRangeLines}
                />
              </>
            ) : undefined
          }
          note={
            <>
              Nothing has changed yet. Each region is applied only if its price is still the one shown here, and checked again just before the
              write; if one has changed, you review that item again before it is written.{' '}
              {fixedCurrency ? <>Regions billed in another currency than {fixedCurrency} get the price converted with the exchange rates shown. </> : null}
              {type === 'subscription' ? 'Existing subscribers stay on their price (a legacy price cohort) until it is migrated.' : null}
            </>
          }
          planSubject={`google-play-bulk-${type}s`}
          applying={isSubmitting}
          onApply={handleApply}
        />
      </DialogContent>
    </Dialog>
  );
}
