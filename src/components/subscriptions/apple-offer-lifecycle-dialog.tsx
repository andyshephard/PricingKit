'use client';

import { useEffect, useMemo, useState } from 'react';
import { Loader2 } from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { ReviewDialog } from '@/components/pricing/review-dialog';
import { isCalendarDate, serializeChangeSet, type StoreOffer } from '@/lib/pricing';
import { useApplyAppleOfferPlan, usePlanAppleOffer, type OfferLifecycleRequest } from '@/hooks/use-apple-subscription-offers';
import { endsOnDate, lifecycleReviewChanges, localToday, offerLifecycleKey, type LifecycleAction, type LifecycleKind } from './apple-offer-lifecycle';
import { CONFIRM_HASH, downloadText, OfferRunResult, PlanDownloadLink, planFiles, usePlanUrl } from './offer-run-result';

const KIND_NAMES: Record<LifecycleKind, string> = {
  'apple.offerCode': 'offer code',
  'apple.intro': 'introductory offer',
  'apple.winBack': 'win-back offer',
};

/** What the action does, shown before anything is planned */
function explanation(kind: LifecycleKind, action: LifecycleAction): string {
  if (kind === 'apple.offerCode') {
    return action === 'deactivate'
      ? 'Deactivating marks the offer code inactive in App Store Connect, so its codes can no longer be redeemed. Codes already redeemed keep their offer. Activate turns it back on; the offer and its codes are not deleted.'
      : 'Activating marks the offer code active again in App Store Connect, so its codes can be redeemed.';
  }
  return action === 'deactivate'
    ? `Deactivating ends the ${KIND_NAMES[kind]}: PricingKit sets its end date in App Store Connect${kind === 'apple.intro' ? ' in every territory it has' : ''}, and it isn't offered after that date. It is not deleted: Activate removes the end date again.`
    : `Activating removes the ${KIND_NAMES[kind]}'s end date in App Store Connect, so it runs on with no end.`;
}

/**
 * End (deactivate) or re-activate an offer code, introductory or win-back
 * offer: plan it (reads only), review the one change (active switch or end
 * date, before and after) with the plan's hash, apply, then show the run
 * with its log and the CLI resume / undo commands.
 */
export function AppleOfferLifecycleDialog({
  subscriptionId,
  offer,
  kind,
  action,
  open,
  onOpenChange,
}: {
  subscriptionId: string;
  offer: StoreOffer;
  kind: LifecycleKind;
  action: LifecycleAction;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const dated = action === 'deactivate' && endsOnDate(kind);
  const [endDate, setEndDate] = useState(() => localToday());
  const [confirming, setConfirming] = useState(false);
  const plan = usePlanAppleOffer(subscriptionId);
  const apply = useApplyAppleOfferPlan(subscriptionId);

  // A changed end date invalidates the preview: nothing is applied that wasn't shown
  const { reset: resetPlan } = plan;
  const { reset: resetApply } = apply;
  useEffect(() => {
    resetPlan();
    resetApply();
  }, [endDate, resetPlan, resetApply]);

  const key = offerLifecycleKey(offer);
  const request: OfferLifecycleRequest =
    action === 'deactivate' ? { action, kind, offer: key, ...(dated ? { endDate } : {}) } : { action, kind, offer: key };
  const formValid = !dated || isCalendarDate(endDate);

  const result = plan.data;
  const op = result?.changeSet.ops[0];
  const changes = useMemo(() => (op ? lifecycleReviewChanges(op, kind) : []), [op, kind]);
  const run = apply.data?.run;
  const planUrl = usePlanUrl(result?.changeSet);
  const { planFile } = planFiles(result?.changeSet);
  const name = offer.name ?? offer.key;
  const verb = action === 'deactivate' ? 'Deactivate' : 'Activate';

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-xl">
        <DialogHeader>
          <DialogTitle>
            {verb} {KIND_NAMES[kind]}
          </DialogTitle>
          <DialogDescription>{explanation(kind, action)}</DialogDescription>
          <p className="text-xs text-muted-foreground">
            The web app keeps nothing: it can&apos;t resume or undo a run. Download the plan and, after applying, the run log; the{' '}
            <span className="font-mono">pricingkit</span> CLI can then resume the run or undo it (see the run result).
          </p>
        </DialogHeader>

        <p className="text-sm">
          <span className="font-bold">{name}</span>
          {offer.name && kind !== 'apple.intro' && <span className="ml-2 font-mono text-xs text-muted-foreground">{offer.key}</span>}
        </p>

        <div className="flex flex-wrap items-end gap-3">
          {dated && (
            <div className="space-y-1">
              <Label htmlFor="offer-end-date">End date</Label>
              <Input id="offer-end-date" type="date" className="w-44" value={endDate} onChange={(e) => setEndDate(e.target.value)} />
            </div>
          )}
          <Button variant="outline" disabled={!formValid || plan.isPending} onClick={() => plan.mutate(request)}>
            {plan.isPending && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
            Preview
          </Button>
        </div>
        {dated && (
          <p className="text-xs text-muted-foreground">
            Defaults to today. Not yet confirmed against App Store Connect: whether Apple accepts an end date in the past, and whether the offer still
            runs on the end date itself or stops the day before.
          </p>
        )}

        {plan.error && <p className="text-sm text-destructive">{plan.error.message}</p>}
        {result && op && (
          <div className="space-y-2">
            <div className="flex flex-wrap items-center gap-2 text-sm">
              <Badge>{verb}</Badge>
              {changes.map((c) => (
                <span key={c.id}>
                  {c.label}: <span className="font-mono">{c.before}</span> → <span className="font-mono">{c.after}</span>
                </span>
              ))}
              <PlanDownloadLink url={planUrl} fileName={planFile} />
            </div>
          </div>
        )}

        {run && result && apply.data && (
          // Undo of an end / re-activation is the opposite switch: nothing is deleted, so no --force-delete
          <OfferRunResult run={run} summary={apply.data.summary} changeSet={result.changeSet} hash={result.hash} undoForceDelete={false} />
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

      {result && (
        <ReviewDialog
          open={confirming}
          onOpenChange={setConfirming}
          context={
            <>
              {KIND_NAMES[kind][0].toUpperCase() + KIND_NAMES[kind].slice(1)} <span className="font-mono">{name}</span> · subscription {subscriptionId}
            </>
          }
          noun={{ one: 'offer change', other: 'offer changes' }}
          changes={changes}
          stats={[
            { label: action === 'deactivate' ? 'Offers ended' : 'Offers re-activated', value: 1 },
            { label: 'Prices changed', value: 0 },
            { label: 'Offers deleted', value: 0 },
          ]}
          note={
            <>
              Exactly what the preview showed is applied, confirmed with the plan&apos;s hash. The offer is checked against App Store Connect first and
              nothing is sent if it changed since the preview. Download the plan now and the run log afterwards: the CLI can undo the change.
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
