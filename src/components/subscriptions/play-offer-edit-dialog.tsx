'use client';

import { useEffect, useMemo, useState } from 'react';
import { AlertTriangle, Download, Loader2 } from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { ReviewDialog } from '@/components/pricing/review-dialog';
import { countChanges } from '@/components/pricing/review-summary';
import { describePlayPhase, describePlayRegionPrice, serializeChangeSet, serializeRun, type OfferStrategyPreview, type PlayOfferPhase, type PlayPreviewRow, type StoreOffer } from '@/lib/pricing';
import { RoundingSelect, StrategyFields } from '@/components/pricing/offer-pricing-picker';
import { isPppFill, strategyDetail } from '@/components/pricing/offer-pricing';
import { useApplyPlayOfferPlan, usePlanPlayOffer } from '@/hooks/use-play-subscription-offers';
import {
  editRequest,
  initialEditForm,
  PHASE_RULE_LABELS,
  phaseRuleTypes,
  phaseTableRegions,
  playOfferReviewChanges,
  removedTags,
  type PhaseForm,
  type PhaseRuleType,
  type PlayOfferEditForm,
  type PlayOfferPlanRequest,
  type TargetingForm,
} from './play-offer-edit';

export type PlayOfferDialogAction = 'edit' | 'activate' | 'deactivate';

/** A 32-digit confirm hash, the only shape the apply route accepts */
const CONFIRM_HASH = /^[0-9a-f]{32}$/;

const TITLES: Record<PlayOfferDialogAction, string> = { edit: 'Edit offer', activate: 'Activate offer', deactivate: 'Deactivate offer' };

function downloadText(text: string, fileName: string) {
  const url = URL.createObjectURL(new Blob([text], { type: 'application/json' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = fileName;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 0);
}

function PhaseFields({
  index,
  phase,
  form,
  regions,
  onChange,
  preview,
}: {
  index: number;
  phase: PlayOfferPhase;
  form: PhaseForm;
  regions: string[];
  onChange: (form: PhaseForm) => void;
  /** The last plan's strategy preview, when it is this phase's (PPP fills to copy into the table) */
  preview?: OfferStrategyPreview;
}) {
  const id = `play-offer-phase-${index}`;
  const perRegion = form.type === 'fixed' || form.type === 'play.absoluteDiscount';
  return (
    <fieldset className="space-y-2 rounded-xl border border-line p-3">
      <legend className="px-1 text-sm font-medium">
        Phase {index + 1}: {describePlayPhase(phase)}
      </legend>
      <div className="flex flex-wrap items-end gap-3">
        <div className="space-y-1">
          <Label>Pricing</Label>
          <Select value={form.type} onValueChange={(v) => onChange({ ...form, type: v as PhaseRuleType })}>
            <SelectTrigger className="w-60" aria-label={`Phase ${index + 1} pricing`}>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {phaseRuleTypes(phase).map((t) => (
                <SelectItem key={t} value={t}>
                  {PHASE_RULE_LABELS[t]}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
        {form.type === 'percentOfCurrent' && (
          <div className="space-y-1">
            <Label htmlFor={`${id}-pct`}>Percent of the base price over the phase</Label>
            <Input id={`${id}-pct`} className="w-24" inputMode="decimal" value={form.percent} onChange={(e) => onChange({ ...form, percent: e.target.value })} />
          </div>
        )}
        {(form.type === 'percentOfCurrent' || form.type === 'fixed') && (
          <RoundingSelect id={`${id}-rounding`} value={form.rounding} onChange={(rounding) => onChange({ ...form, rounding })} />
        )}
        {form.type === 'play.relativeDiscount' && (
          <div className="space-y-1">
            <Label htmlFor={`${id}-off`}>Percent off</Label>
            <Input id={`${id}-off`} className="w-24" inputMode="decimal" value={form.percentOff} onChange={(e) => onChange({ ...form, percentOff: e.target.value })} />
          </div>
        )}
      </div>
      {form.type === 'strategy' && (
        <StrategyFields
          idPrefix={id}
          form={form.strategy}
          onChange={(strategy) => onChange({ ...form, strategy })}
          preview={preview}
          unit="the price of each charge in this phase"
        />
      )}
      {perRegion && (
        <div className="max-h-56 overflow-auto rounded-lg border border-line">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead className="w-16">Region</TableHead>
                <TableHead>Now</TableHead>
                <TableHead>{form.type === 'fixed' ? 'Offer price' : 'Amount off'} (in the region&apos;s billing currency; empty keeps the current one)</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {regions.map((region) => (
                <TableRow key={region}>
                  <TableCell className="font-mono">{region}</TableCell>
                  <TableCell className="font-mono text-xs">{phase.regions[region] ? describePlayRegionPrice(phase.regions[region]) : 'added'}</TableCell>
                  <TableCell>
                    <Input
                      aria-label={`Phase ${index + 1} ${region}`}
                      className="h-8 w-28 font-mono"
                      inputMode="decimal"
                      value={form.amounts[region] ?? ''}
                      onChange={(e) => onChange({ ...form, amounts: { ...form.amounts, [region]: e.target.value } })}
                    />
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
      )}
    </fieldset>
  );
}

function TargetingFields({ form, onChange }: { form: TargetingForm; onChange: (form: TargetingForm) => void }) {
  const scopes: Array<[TargetingForm['scope'], string]> =
    form.type === 'acquisition'
      ? [
          ['anySubscriptionInApp', 'Never had any subscription in the app'],
          ['thisSubscription', 'Never had this subscription'],
        ]
      : [
          ['thisSubscription', 'Currently has this subscription'],
          ['specific', 'Currently has another subscription'],
        ];
  return (
    <div className="flex flex-wrap items-end gap-3">
      <div className="space-y-1">
        <Label>Eligibility</Label>
        <Select
          value={form.type}
          onValueChange={(v) => onChange({ ...form, type: v as TargetingForm['type'], scope: v === 'acquisition' ? 'anySubscriptionInApp' : 'thisSubscription' })}
        >
          <SelectTrigger className="w-56" aria-label="Eligibility">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="developerDetermined">Developer-determined</SelectItem>
            <SelectItem value="acquisition">New customer acquisition</SelectItem>
            <SelectItem value="upgrade">Upgrade</SelectItem>
          </SelectContent>
        </Select>
      </div>
      {form.type !== 'developerDetermined' && (
        <div className="space-y-1">
          <Label>Who</Label>
          <Select value={form.scope} onValueChange={(v) => onChange({ ...form, scope: v as TargetingForm['scope'] })}>
            <SelectTrigger className="w-72" aria-label="Eligibility scope">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {scopes.map(([value, label]) => (
                <SelectItem key={value} value={value}>
                  {label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
      )}
      {form.type === 'upgrade' && form.scope === 'specific' && (
        <div className="space-y-1">
          <Label htmlFor="play-offer-upgrade-from">Subscription (product ID)</Label>
          <Input id="play-offer-upgrade-from" className="w-48 font-mono" value={form.specificSubscription} onChange={(e) => onChange({ ...form, specificSubscription: e.target.value })} />
        </div>
      )}
      {form.type === 'upgrade' && (
        <>
          <div className="space-y-1">
            <Label htmlFor="play-offer-upgrade-period">Billed every (optional, e.g. P1M)</Label>
            <Input id="play-offer-upgrade-period" className="w-24 font-mono" value={form.billingPeriodDuration} onChange={(e) => onChange({ ...form, billingPeriodDuration: e.target.value })} />
          </div>
          <label className="flex items-center gap-2 text-sm">
            <Checkbox checked={form.oncePerUser} onCheckedChange={(v) => onChange({ ...form, oncePerUser: v === true })} />
            Once per user
          </label>
        </>
      )}
    </div>
  );
}

function PreviewTable({ rows, phaseCount, strategy }: { rows: PlayPreviewRow[]; phaseCount: number; strategy?: OfferStrategyPreview }) {
  if (rows.length === 0) return null;
  return (
    <div className="max-h-72 overflow-auto rounded-xl border border-line">
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead className="w-16">Region</TableHead>
            {phaseCount > 1 && <TableHead>Phase</TableHead>}
            <TableHead>Base price</TableHead>
            <TableHead>Base over the phase</TableHead>
            <TableHead>Offer price</TableHead>
            <TableHead>Discount</TableHead>
            <TableHead>Notes</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {rows.map((r) => {
            // The strategy-priced phase: how each region was priced, PPP fills marked
            const priced = strategy && (r.phase ?? 1) === (strategy.phase ?? 1) ? strategy : undefined;
            return (
            <TableRow key={`${r.region}-${r.phase ?? 1}`}>
              <TableCell className="font-mono">
                {r.region}
                {isPppFill(priced, r.region) && <span className="ml-1 text-xs text-muted-foreground">PPP fill</span>}
              </TableCell>
              {phaseCount > 1 && <TableCell>{r.phase ?? 1}</TableCell>}
              <TableCell>{r.basePrice ? `${r.basePrice} ${r.currency}` : '–'}</TableCell>
              <TableCell>{r.proratedBase ? `${r.proratedBase} ${r.currency}` : '–'}</TableCell>
              <TableCell>{r.offerPrice !== null ? `${r.estimated ? '≈ ' : ''}${r.offerPrice} ${r.currency}` : '–'}</TableCell>
              <TableCell>{r.discountPercent !== null ? `${r.discountPercent}%` : '–'}</TableCell>
              <TableCell className="text-xs">
                {priced && <span className="block text-muted-foreground">{strategyDetail(priced, r.region, r.exactTarget ? { amount: r.exactTarget, currency: r.currency } : undefined)}</span>}
                {r.flags.map((f) => (
                  <span key={f.code} className={f.severity === 'error' ? 'text-destructive' : 'text-change'}>
                    {f.message}{' '}
                  </span>
                ))}
              </TableCell>
            </TableRow>
            );
          })}
        </TableBody>
      </Table>
    </div>
  );
}

/**
 * Edit, activate or deactivate an existing Google Play offer: plan it on the
 * server (reads only), preview every region (base price, base over the
 * phase, offer price, estimated for discounts, warnings), review the changes
 * (ReviewDialog, Download plan), apply with the plan's hash, then show the
 * run with its log to download and the CLI resume and undo commands.
 */
export function PlayOfferEditDialog({
  productId,
  offer,
  action,
  open,
  onOpenChange,
}: {
  productId: string;
  offer: StoreOffer;
  action: PlayOfferDialogAction;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const state = offer.play!.offer;
  const basePlanId = offer.play!.basePlanId;
  const [form, setForm] = useState<PlayOfferEditForm>(() => initialEditForm(state));
  const [confirming, setConfirming] = useState(false);
  const plan = usePlanPlayOffer(productId);
  const apply = useApplyPlayOfferPlan(productId);

  // A changed form invalidates the preview: nothing is applied that wasn't shown
  const { reset: resetPlan } = plan;
  const { reset: resetApply } = apply;
  useEffect(() => {
    resetPlan();
    resetApply();
  }, [form, resetPlan, resetApply]);

  const built: { request: PlayOfferPlanRequest } | { error: string } = action === 'edit' ? editRequest(state, basePlanId, form) : { request: { action, basePlanId, offerId: offer.key } };
  const removing = action === 'edit' ? removedTags(state, form) : [];
  const regions = phaseTableRegions(state, form);

  const result = plan.data;
  const entry = result?.entry;
  const skipped = result?.changeSet.skipped?.filter((s) => s.reason !== 'ALREADY_AT_TARGET') ?? [];
  const run = apply.data?.run ?? apply.error?.run;
  const summary = apply.data?.summary;
  const runUrl = useMemo(() => (run ? URL.createObjectURL(new Blob([serializeRun(run)], { type: 'application/json' })) : undefined), [run]);
  useEffect(() => () => (runUrl ? URL.revokeObjectURL(runUrl) : undefined), [runUrl]);
  const planUrl = useMemo(() => (result ? URL.createObjectURL(new Blob([serializeChangeSet(result.changeSet)], { type: 'application/json' })) : undefined), [result]);
  useEffect(() => () => (planUrl ? URL.revokeObjectURL(planUrl) : undefined), [planUrl]);
  // File names the CLI's defaults expect: <plan>.json, <plan>.run.json, <plan>.undo.json
  const planFile = result ? `${result.changeSet.id}.json` : 'plan.json';
  const runFile = result ? `${result.changeSet.id}.run.json` : 'run.json';
  const phaseCount = state.phases.length;
  const reviewChanges = useMemo(() => (entry ? playOfferReviewChanges(entry, phaseCount) : []), [entry, phaseCount]);
  const reviewCounts = useMemo(() => countChanges(reviewChanges), [reviewChanges]);
  const opKind = result?.changeSet.ops[0]?.kind;
  const preview = entry?.play;

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-3xl">
        <DialogHeader>
          <DialogTitle>
            {TITLES[action]} <span className="font-mono">{offer.key}</span>
          </DialogTitle>
          <DialogDescription>
            {action === 'edit'
              ? `Base plan ${basePlanId}. Change prices per phase, add regions of the base plan, tags, eligibility and the start or end time. The phases themselves (duration, recurrences) stay as they are.`
              : action === 'activate'
                ? `Base plan ${basePlanId}. New customers can get the offer once it is active. An activated offer can't return to draft.`
                : `Base plan ${basePlanId}. New customers can no longer get the offer; subscribers who took it keep it. Activate it again to undo.`}
          </DialogDescription>
          <p className="text-xs text-muted-foreground">
            The web app keeps nothing: it can&apos;t resume or undo a run. Download the plan and, after applying, the run log; the{' '}
            <span className="font-mono">pricingkit</span> CLI can then resume the run or undo it (see the run result).
          </p>
        </DialogHeader>

        {action === 'edit' && (
          <div className="max-h-[45vh] space-y-3 overflow-auto pr-1">
            {state.phases.map((phase, i) => (
              <PhaseFields
                key={i}
                index={i}
                phase={phase}
                form={form.phases[i]}
                regions={regions}
                onChange={(next) => setForm({ ...form, phases: form.phases.map((p, j) => (j === i ? next : p)) })}
                preview={entry?.strategy && (entry.strategy.phase ?? 1) === i + 1 ? entry.strategy : undefined}
              />
            ))}
            <div className="flex flex-wrap items-end gap-3">
              <div className="space-y-1">
                <Label htmlFor="play-offer-add-regions">Add regions (base plan regions, e.g. FR, DE)</Label>
                <Input id="play-offer-add-regions" className="w-64 font-mono" value={form.addRegions} onChange={(e) => setForm({ ...form, addRegions: e.target.value })} />
              </div>
              <div className="space-y-1">
                <Label htmlFor="play-offer-tags">Tags (comma separated)</Label>
                <Input id="play-offer-tags" className="w-72 font-mono" value={form.tags} onChange={(e) => setForm({ ...form, tags: e.target.value })} />
              </div>
            </div>
            {removing.length > 0 && (
              <label className="flex items-start gap-2 text-sm text-change">
                <Checkbox checked={form.allowTagRemoval} onCheckedChange={(v) => setForm({ ...form, allowTagRemoval: v === true })} aria-label="Remove tags" />
                <span>
                  Remove {removing.length === 1 ? 'tag' : 'tags'} <span className="font-mono">{removing.join(', ')}</span>. Tags tell the app how to treat the offer (for example
                  whether a paywall may show it).
                </span>
              </label>
            )}
            <TargetingFields form={form.targeting} onChange={(targeting) => setForm({ ...form, targeting })} />
            <div className="flex flex-wrap items-end gap-3">
              <div className="space-y-1">
                <Label htmlFor="play-offer-start">Start time (UTC, RFC 3339; empty = none)</Label>
                <Input id="play-offer-start" className="w-64 font-mono" placeholder="2027-01-01T00:00:00Z" value={form.startTime} onChange={(e) => setForm({ ...form, startTime: e.target.value })} />
              </div>
              <div className="space-y-1">
                <Label htmlFor="play-offer-end">End time (UTC, RFC 3339; empty = none)</Label>
                <Input id="play-offer-end" className="w-64 font-mono" placeholder="2027-01-31T00:00:00Z" value={form.endTime} onChange={(e) => setForm({ ...form, endTime: e.target.value })} />
              </div>
            </div>
          </div>
        )}

        <div className="flex flex-wrap items-center gap-3">
          <Button variant="outline" disabled={'error' in built || plan.isPending} onClick={() => 'request' in built && plan.mutate(built.request)}>
            {plan.isPending && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
            Preview
          </Button>
          {'error' in built && <p className="text-sm text-destructive">{built.error}</p>}
        </div>

        {plan.error && <p className="text-sm text-destructive">{plan.error.message}</p>}
        {entry && (
          <div className="space-y-2">
            {entry.refusals.map((r) => (
              <p key={r.code} className="flex items-start gap-2 text-sm text-destructive">
                <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
                {r.message}
              </p>
            ))}
            {result!.changeSet.ops.length === 0 && entry.refusals.length === 0 && <p className="text-sm text-muted-foreground">The offer already matches. Nothing to apply.</p>}
            {entry.warnings.map((w) => (
              <p key={w} className="text-xs text-muted-foreground">
                {w}
              </p>
            ))}
            {opKind && (
              <div className="flex flex-wrap gap-2 text-sm">
                <Badge>{opKind === 'updateOfferPrices' ? 'Update prices' : opKind === 'updateOffer' ? 'Update offer' : opKind === 'activateOffer' ? 'Activate' : 'Deactivate'}</Badge>
                {reviewChanges.length > 0 && <Badge variant="secondary">{reviewChanges.length} region prices change</Badge>}
                {skipped.length > 0 && <Badge variant="outline">{skipped.length} can&apos;t be priced</Badge>}
                {planUrl && (
                  <a className="inline-flex items-center gap-1 text-sm underline" href={planUrl} download={planFile}>
                    <Download className="h-4 w-4" />
                    Download plan
                  </a>
                )}
              </div>
            )}
            {preview && <PreviewTable rows={preview.rows} phaseCount={phaseCount} strategy={entry?.strategy} />}
          </div>
        )}

        {run && (
          <div className="space-y-2 rounded-xl border border-line p-3.5">
            <div className="flex flex-wrap items-center gap-2 text-sm">
              <Badge variant={run.status === 'completed' ? 'secondary' : 'destructive'}>{run.status === 'completed' ? 'Applied' : 'Incomplete'}</Badge>
              {summary &&
                Object.entries(summary)
                  .filter(([, n]) => n > 0)
                  .map(([status, n]) => (
                    <Badge key={status} variant="outline">
                      {n} {status}
                    </Badge>
                  ))}
              {planUrl && (
                <a className="inline-flex items-center gap-1 text-sm underline" href={planUrl} download={planFile}>
                  <Download className="h-4 w-4" />
                  Download plan
                </a>
              )}
              {runUrl && (
                <a className="inline-flex items-center gap-1 text-sm underline" href={runUrl} download={runFile}>
                  <Download className="h-4 w-4" />
                  Download run log
                </a>
              )}
            </div>
            <div className="space-y-1 text-xs text-muted-foreground">
              <p>Save both files now: nothing is kept after this dialog closes. With them, the CLI (Google Play service account in the environment) can:</p>
              {run.status !== 'completed' && (
                <p>
                  Resume: <span className="font-mono">pricingkit apply {planFile} --confirm {result?.hash} --resume {runFile}</span>
                </p>
              )}
              <p>
                Undo: <span className="font-mono">pricingkit undo {planFile} {runFile}</span>, review the undo plan it writes, then{' '}
                <span className="font-mono">pricingkit apply {result?.changeSet.id}.undo.json --confirm &lt;its hash&gt;</span>
              </p>
            </div>
            {run.stoppedDetail && <p className="text-sm text-destructive">{run.stoppedDetail}</p>}
            {run.ops
              .filter((r) => r.error || r.warning)
              .map((r) => (
                <p key={r.opId} className="text-sm text-destructive">
                  {r.opId}: {r.error?.message ?? r.warning}
                </p>
              ))}
          </div>
        )}
        {apply.error && <p className="text-sm text-destructive">{apply.error.message}</p>}

        <DialogFooter>
          <Button variant="ghost" onClick={() => onOpenChange(false)}>
            Close
          </Button>
          <Button disabled={!result || result.changeSet.ops.length === 0 || !!run || apply.isPending} onClick={() => setConfirming(true)}>
            Review and apply…
          </Button>
        </DialogFooter>
      </DialogContent>

      {entry && result && (
        <ReviewDialog
          open={confirming}
          onOpenChange={setConfirming}
          context={
            <>
              Google Play offer <span className="font-mono">{entry.key}</span> · {productId} / {basePlanId}
            </>
          }
          noun={{ one: 'offer price', other: 'offer prices' }}
          changes={reviewChanges}
          stats={[
            { label: 'Decreases', value: reviewCounts.decreases },
            { label: 'Increases', value: reviewCounts.increases },
            { label: 'Other changes', value: [preview?.tagChanges.added.length || preview?.tagChanges.removed.length, preview?.eligibilityChange, preview?.timeChanges.length, opKind === 'activateOffer' || opKind === 'deactivateOffer'].filter(Boolean).length },
          ]}
          warning={
            skipped.length > 0 || (result.changeSet.warnings?.length ?? 0) > 0 ? (
              <>
                {skipped.length > 0 && <>{skipped.length} {skipped.length === 1 ? 'region keeps its price' : 'regions keep their price'} (no price could be set: see the preview). </>}
                {(result.changeSet.warnings?.length ?? 0) > 0 && <>{result.changeSet.warnings!.length} {result.changeSet.warnings!.length === 1 ? 'warning' : 'warnings'}: see the preview.</>}
              </>
            ) : undefined
          }
          note={
            <>
              Exactly what the preview showed is applied, confirmed with the plan&apos;s hash. The offer is read from Google Play first: if it changed since the
              preview, nothing is written. The web app can&apos;t resume or undo: download the plan now and the run log afterwards, and use the CLI for either.
            </>
          }
          onDownloadPlan={() => downloadText(serializeChangeSet(result.changeSet), planFile)}
          applying={apply.isPending}
          applyDisabled={!CONFIRM_HASH.test(result.hash) || !!run}
          onApply={() => apply.mutate({ basePlanId, changeSet: result.changeSet, confirm: result.hash }, { onSettled: () => setConfirming(false) })}
        />
      )}
    </Dialog>
  );
}
