'use client';

import { useState } from 'react';
import { AlertTriangle, ChevronDown, Loader2, Plus } from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Skeleton } from '@/components/ui/skeleton';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { PanelCard } from '@/components/pricing/strategy-panel';
import { ApplePricingPicker } from '@/components/pricing/offer-pricing-picker';
import { isPppFill, strategyDetail } from '@/components/pricing/offer-pricing';
import { ReviewDialog } from '@/components/pricing/review-dialog';
import { offerOutline } from '@/components/subscriptions/apple-subscription-offers';
import { CONFIRM_HASH, downloadText, OfferRunResult, PlanDownloadLink, planFiles, usePlanUrl } from '@/components/subscriptions/offer-run-result';
import { cn } from '@/lib/utils';
import { APPLE_IAP_OFFER_CODE_ELIGIBILITIES, serializeChangeSet, type StoreOffer } from '@/lib/pricing';
import { useApplyInAppOfferPlan, useInAppOffers, usePlanInAppOffer, type InAppOfferPlanRequest, type InAppStore } from '@/hooks/use-inapp-offers';
import {
  ELIGIBILITY_LABELS,
  emptyInAppOfferForm,
  inAppOfferCreateRequest,
  inAppOfferFormProblems,
  inAppOfferReviewChanges,
  inAppOfferStateChange,
  inAppUndoNeedsForce,
  summarizeInAppOffer,
  type InAppOfferForm,
} from './inapp-offer-form';

const NOUN: Record<InAppStore, string> = { google: 'offer', apple: 'offer code' };
const CONSOLE: Record<InAppStore, string> = { google: 'Play Console', apple: 'App Store Connect' };

type DialogState = { action: 'create' } | { action: 'activate' | 'deactivate'; offer: string };

/**
 * Plan -> review -> apply for one in-app purchase offer change: a create from
 * a percent-of-current rule, or activating / deactivating an offer. The web
 * app keeps nothing: the plan and run log are offered as downloads for the
 * CLI's resume and undo.
 */
function InAppOfferDialog({ store, productId, state, onClose }: { store: InAppStore; productId: string; state: DialogState; onClose: () => void }) {
  const plan = usePlanInAppOffer(store, productId);
  const apply = useApplyInAppOfferPlan(store, productId);
  const [form, setForm] = useState<InAppOfferForm>(() => emptyInAppOfferForm(store));
  const [confirming, setConfirming] = useState(false);
  const result = plan.data;
  const run = apply.data?.run;
  const { planFile } = planFiles(result?.changeSet);
  const planUrl = usePlanUrl(result?.changeSet);
  const creating = state.action === 'create';
  const problems = creating ? inAppOfferFormProblems(form, store) : [];
  const request: InAppOfferPlanRequest = state.action === 'create' ? inAppOfferCreateRequest(form, store) : { action: state.action, offer: state.offer };
  const entry = result?.entry ?? null;
  const stateChange = entry ? inAppOfferStateChange(entry) : null;
  const changes = entry ? [...(stateChange ? [stateChange] : []), ...(entry.action === 'create' || entry.action === 'update' ? inAppOfferReviewChanges(entry) : [])] : [];
  const title = creating ? `New ${NOUN[store]}` : `${state.action === 'activate' ? 'Activate' : 'Deactivate'} ${NOUN[store]}`;
  const edit = (patch: Partial<InAppOfferForm>) => {
    setForm((f) => ({ ...f, ...patch }));
    plan.reset();
  };

  return (
    <Dialog open onOpenChange={(next) => !next && onClose()}>
      <DialogContent className="sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>
            {creating
              ? store === 'google'
                ? 'An offer on this one-time product, priced at a percentage of its current price, a fixed price per region or an index strategy. PricingKit sends each region an exact amount off (current price minus the offer price), raised to the region’s Play minimum when needed.'
                : 'An offer code for this in-app purchase, priced at a percentage of its current price, a fixed price per territory or an index strategy, snapped to each territory’s price points. PricingKit never creates or shows redeemable code values: make the codes in App Store Connect.'
              : state.action === 'deactivate'
                ? 'Customers can no longer take this offer. Activate it again at any time.'
                : 'Customers can take this offer again.'}
          </DialogDescription>
          <p className="text-xs text-muted-foreground">
            The web app keeps nothing: download the plan and, after applying, the run log; the <span className="font-mono">pricingkit</span> CLI can resume or
            undo the run. Play discounts and tags: use the CLI (<span className="font-mono">inAppOffers</span> in an offer plan spec).
          </p>
        </DialogHeader>

        {creating ? (
          <div className="grid gap-3 sm:grid-cols-2">
            <div className="space-y-1">
              <Label htmlFor="inapp-offer-id">{store === 'google' ? 'Offer ID' : 'Offer code name'}</Label>
              <Input id="inapp-offer-id" value={form.id} onChange={(e) => edit({ id: e.target.value })} placeholder={store === 'google' ? 'spring-sale' : 'Spring sale'} />
            </div>
            <div className="sm:col-span-2">
              <ApplePricingPicker form={form.pricing} onChange={(pricing) => edit({ pricing })} preview={entry?.strategy} payUpFront={false} inApp={{ snap: store === 'apple' }} />
            </div>
            {store === 'apple' ? (
              <fieldset className="space-y-1.5 sm:col-span-2">
                <legend className="text-sm font-medium">Who can redeem it</legend>
                {APPLE_IAP_OFFER_CODE_ELIGIBILITIES.map((e) => (
                  <label key={e} className="flex items-center gap-2 text-sm">
                    <Checkbox
                      checked={form.eligibilities.includes(e)}
                      onCheckedChange={(checked) => edit({ eligibilities: checked ? [...form.eligibilities, e] : form.eligibilities.filter((x) => x !== e) })}
                    />
                    {ELIGIBILITY_LABELS[e]}
                  </label>
                ))}
              </fieldset>
            ) : (
              <>
                <div className="space-y-1">
                  <Label htmlFor="inapp-offer-end">End time (optional, UTC)</Label>
                  <Input id="inapp-offer-end" value={form.endTime} onChange={(e) => edit({ endTime: e.target.value })} placeholder="2027-01-31T00:00:00Z" />
                </div>
                <div className="space-y-1">
                  <Label htmlFor="inapp-offer-limit">Redemption limit (optional)</Label>
                  <Input id="inapp-offer-limit" inputMode="numeric" value={form.redemptionLimit} onChange={(e) => edit({ redemptionLimit: e.target.value })} placeholder="unlimited" />
                </div>
                <label className="flex items-center gap-2 text-sm sm:col-span-2">
                  <Checkbox checked={form.state === 'DRAFT'} onCheckedChange={(checked) => edit({ state: checked ? 'DRAFT' : 'ACTIVE' })} />
                  Create as a draft (don&apos;t activate it yet)
                </label>
              </>
            )}
          </div>
        ) : (
          <p className="font-mono text-sm font-bold break-all">{state.offer}</p>
        )}

        {problems.length > 0 && form.id !== '' && (
          <ul className="space-y-0.5 text-sm text-destructive">
            {problems.map((p) => (
              <li key={p}>{p}</li>
            ))}
          </ul>
        )}

        <div>
          <Button variant="outline" disabled={problems.length > 0 || plan.isPending || !!run} onClick={() => plan.mutate(request)}>
            {plan.isPending && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
            Preview
          </Button>
        </div>
        {plan.error && <p className="text-sm text-destructive">{plan.error.message}</p>}

        {result && entry && (
          <div className="space-y-2">
            <div className="flex flex-wrap items-center gap-2 text-sm">
              <Badge variant={entry.action === 'refused' ? 'destructive' : 'secondary'}>{entry.action === 'none' ? 'Nothing to change' : entry.action}</Badge>
              <span>
                {result.changeSet.ops.length} {result.changeSet.ops.length === 1 ? 'change' : 'changes'}
              </span>
              <PlanDownloadLink url={planUrl} fileName={planFile} />
            </div>
            {entry.refusals.map((r) => (
              <p key={r.code + r.message} className="text-sm text-destructive">
                {r.message}
              </p>
            ))}
            {entry.warnings.map((w) => (
              <p key={w} className="flex items-start gap-2 text-xs text-muted-foreground">
                <AlertTriangle className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
                {w}
              </p>
            ))}
            {entry.rows.length > 0 && (
              <div className="max-h-72 overflow-auto rounded-xl border border-line">
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>Territory</TableHead>
                      <TableHead>Current price</TableHead>
                      <TableHead>Offer price</TableHead>
                      {store === 'google' && <TableHead>Amount off</TableHead>}
                      <TableHead>Notes</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {entry.rows.map((row) => (
                      <TableRow key={row.territory}>
                        <TableCell className="font-mono">{row.territory}</TableCell>
                        <TableCell className="font-mono">{row.currentPrice ? `${row.currentPrice} ${row.currency}` : '-'}</TableCell>
                        <TableCell className="font-mono">{row.offerPrice ? `${row.offerPrice} ${row.currency}` : '-'}</TableCell>
                        {store === 'google' && <TableCell className="font-mono">{row.discount ? `${row.discount} ${row.currency}` : '-'}</TableCell>}
                        <TableCell className="text-xs">
                          {[
                            ...(isPppFill(entry.strategy, row.territory) ? ['PPP fill'] : []),
                            ...row.flags,
                            ...(entry.strategy ? [strategyDetail(entry.strategy, row.territory, { amount: row.target, currency: row.currency })] : []),
                          ]
                            .filter(Boolean)
                            .join(' · ')}
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </div>
            )}
          </div>
        )}

        {run && result && apply.data && (
          <OfferRunResult run={run} summary={apply.data.summary} changeSet={result.changeSet} hash={result.hash} undoForceDelete={inAppUndoNeedsForce(result.changeSet, run)} />
        )}
        {apply.error && <p className="text-sm text-destructive">{apply.error.message}</p>}

        <DialogFooter>
          <Button variant="ghost" onClick={onClose}>
            Close
          </Button>
          <Button disabled={!result || result.changeSet.ops.length === 0 || !!run || apply.isPending} onClick={() => setConfirming(true)}>
            Review and apply…
          </Button>
        </DialogFooter>
      </DialogContent>

      {result && (
        <ReviewDialog
          open={confirming}
          onOpenChange={setConfirming}
          context={
            <>
              {title} · <span className="font-mono">{entry?.key}</span> · {productId}
            </>
          }
          noun={{ one: 'offer change', other: 'offer changes' }}
          changes={changes}
          stats={[
            { label: 'Offers created', value: result.changeSet.ops.filter((op) => op.kind === 'createOffer').length },
            { label: 'Offers deleted', value: 0 },
          ]}
          note={
            <>
              Exactly what the preview showed is applied, confirmed with the plan&apos;s hash. The offer is read from {CONSOLE[store]} first and nothing is sent if it
              changed since the preview. Download the plan now and the run log afterwards: the CLI can undo the change.
            </>
          }
          onDownloadPlan={() => downloadText(serializeChangeSet(result.changeSet), planFile)}
          applying={apply.isPending}
          applyDisabled={!CONFIRM_HASH.test(result.hash) || !!run}
          onApply={() => apply.mutate({ changeSet: result.changeSet, confirm: result.hash }, { onSettled: () => setConfirming(false) })}
        />
      )}
    </Dialog>
  );
}

export function InAppOfferItem({ offer, onAction }: { offer: StoreOffer; onAction: (state: DialogState) => void }) {
  const [open, setOpen] = useState(false);
  const s = summarizeInAppOffer(offer);
  const pricesId = `inapp-offer-prices-${offer.key}`.replace(/[^A-Za-z0-9_-]/g, '-');
  return (
    <li className="rounded-xl border border-line p-3.5">
      <div className="flex flex-wrap items-start gap-x-3 gap-y-1">
        <p className="min-w-0 flex-1 font-mono font-bold break-all">{s.key}</p>
        <Badge variant={s.statusVariant}>{s.status}</Badge>
      </div>
      {s.details.length > 0 && <p className="mt-1 text-[13px] text-muted-foreground">{s.details.join(' · ')}</p>}
      {s.problems.length > 0 && (
        <>
          <div className="mt-2 flex items-start gap-2 text-sm text-destructive">
            <AlertTriangle className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
            <span>{s.problems.join('; ')}</span>
          </div>
          <p className="mt-2 text-[13px] text-muted-foreground">View only: PricingKit doesn&apos;t change an offer it can&apos;t read exactly.</p>
        </>
      )}
      <div className="mt-3 flex flex-wrap gap-2">
        <button type="button" className={offerOutline} onClick={() => setOpen(!open)} aria-expanded={open} aria-controls={pricesId}>
          <ChevronDown className={cn('size-3.5 transition-transform', open && 'rotate-180')} aria-hidden="true" />
          {open ? 'Hide prices' : 'Show prices'}
        </button>
        {s.canDeactivate && (
          <button type="button" className={offerOutline} onClick={() => onAction({ action: 'deactivate', offer: offer.key })}>
            Deactivate
          </button>
        )}
        {s.canActivate && (
          <button type="button" className={offerOutline} onClick={() => onAction({ action: 'activate', offer: offer.key })}>
            Activate
          </button>
        )}
      </div>
      {open && (
        <ul id={pricesId} className="mt-3 grid gap-x-4 gap-y-0.5 font-mono text-[13px] sm:grid-cols-3">
          {s.prices.map((p) => (
            <li key={p.territory}>
              {p.territory}: {p.text}
            </li>
          ))}
          {Object.entries(offer.territoryProblems ?? {}).map(([t, problem]) => (
            <li key={`problem-${t}`} className="text-destructive">
              {t}: {problem}
            </li>
          ))}
        </ul>
      )}
    </li>
  );
}

/**
 * The Offers card on an in-app purchase page: Google Play one-time product
 * offers or App Store offer codes, with their state and prices. Readable
 * offers can be activated / deactivated, and a new one created from a
 * percent-of-current rule (plan, review, apply). Deleting is CLI-only.
 */
export function InAppOffersCard({ store, productId }: { store: InAppStore; productId: string }) {
  const { data, isLoading, error } = useInAppOffers(store, productId);
  const [dialog, setDialog] = useState<DialogState | null>(null);
  return (
    <PanelCard title={store === 'google' ? 'Offers' : 'Offer codes'}>
      {isLoading ? (
        <Skeleton className="h-24 w-full" />
      ) : error ? (
        <p className="text-sm text-destructive">{error.message}</p>
      ) : !data?.offers.length ? (
        <p className="text-sm text-muted-foreground">{store === 'google' ? 'No offers on this product.' : 'No offer codes on this in-app purchase.'}</p>
      ) : (
        <ul className="space-y-3">
          {data.offers.map((offer) => (
            <InAppOfferItem key={offer.storeId} offer={offer} onAction={setDialog} />
          ))}
        </ul>
      )}
      <div className="mt-3.5 flex flex-wrap items-center gap-3">
        <Button variant="outline" size="sm" onClick={() => setDialog({ action: 'create' })}>
          <Plus className="mr-1 h-4 w-4" aria-hidden="true" />
          New {NOUN[store]}
        </Button>
        <p className="text-xs text-muted-foreground">
          {store === 'google' ? 'Deleting a draft offer is CLI-only (pricingkit offer delete).' : "Apple's API can't delete an offer code: deactivate it instead."}
        </p>
      </div>
      {dialog && <InAppOfferDialog key={JSON.stringify(dialog)} store={store} productId={productId} state={dialog} onClose={() => setDialog(null)} />}
    </PanelCard>
  );
}
