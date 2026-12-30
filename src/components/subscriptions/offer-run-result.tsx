'use client';

import { useEffect, useMemo } from 'react';
import { Download } from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { serializeChangeSet, serializeRun, type ApplyRun, type ChangeSet, type OpStatus } from '@/lib/pricing';

/** A 32-digit confirm hash, the only shape the apply route accepts */
export const CONFIRM_HASH = /^[0-9a-f]{32}$/;

export function downloadText(text: string, fileName: string) {
  const url = URL.createObjectURL(new Blob([text], { type: 'application/json' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = fileName;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 0);
}

/** File names the CLI's defaults expect: <plan>.json, <plan>.run.json, <plan>.undo.json */
export function planFiles(changeSet: ChangeSet | undefined) {
  return {
    planFile: changeSet ? `${changeSet.id}.json` : 'plan.json',
    runFile: changeSet ? `${changeSet.id}.run.json` : 'run.json',
    undoFile: changeSet ? `${changeSet.id}.undo.json` : 'plan.undo.json',
  };
}

/** An object URL for a plan download, revoked when the plan changes */
export function usePlanUrl(changeSet: ChangeSet | undefined): string | undefined {
  const url = useMemo(() => (changeSet ? URL.createObjectURL(new Blob([serializeChangeSet(changeSet)], { type: 'application/json' })) : undefined), [changeSet]);
  useEffect(() => () => (url ? URL.revokeObjectURL(url) : undefined), [url]);
  return url;
}

export function PlanDownloadLink({ url, fileName }: { url: string | undefined; fileName: string }) {
  if (!url) return null;
  return (
    <a className="inline-flex items-center gap-1 text-sm underline" href={url} download={fileName}>
      <Download className="h-4 w-4" />
      Download plan
    </a>
  );
}

/**
 * The result of an offer apply: status, op counts, plan and run log
 * downloads, and the CLI commands that resume or undo the run (the web app
 * keeps nothing). `undoForceDelete`: the undo plan deletes something (undo of
 * a create), so its apply needs --force-delete.
 */
export function OfferRunResult({
  run,
  summary,
  changeSet,
  hash,
  undoForceDelete,
}: {
  run: ApplyRun;
  summary: Record<OpStatus, number>;
  changeSet: ChangeSet;
  hash: string;
  undoForceDelete: boolean;
}) {
  const runUrl = useMemo(() => URL.createObjectURL(new Blob([serializeRun(run)], { type: 'application/json' })), [run]);
  useEffect(() => () => URL.revokeObjectURL(runUrl), [runUrl]);
  const planUrl = usePlanUrl(changeSet);
  const { planFile, runFile, undoFile } = planFiles(changeSet);
  return (
    <div className="space-y-2 rounded-xl border border-line p-3.5">
      <div className="flex flex-wrap items-center gap-2 text-sm">
        <Badge variant={run.status === 'completed' ? 'secondary' : 'destructive'}>{run.status === 'completed' ? 'Applied' : 'Incomplete'}</Badge>
        {Object.entries(summary)
          .filter(([, n]) => n > 0)
          .map(([status, n]) => (
            <Badge key={status} variant="outline">
              {n} {status}
            </Badge>
          ))}
        <PlanDownloadLink url={planUrl} fileName={planFile} />
        <a className="inline-flex items-center gap-1 text-sm underline" href={runUrl} download={runFile}>
          <Download className="h-4 w-4" />
          Download run log
        </a>
      </div>
      <div className="space-y-1 text-xs text-muted-foreground">
        <p>Save both files now: nothing is kept after this dialog closes. With them, the CLI (App Store Connect key in the environment) can:</p>
        {run.status !== 'completed' && (
          <p>
            Resume: <span className="font-mono">pricingkit apply {planFile} --confirm {hash} --resume {runFile}</span>
          </p>
        )}
        <p>
          Undo: <span className="font-mono">pricingkit undo {planFile} {runFile}</span>, review the undo plan it writes, then{' '}
          <span className="font-mono">
            pricingkit apply {undoFile} --confirm &lt;its hash&gt;{undoForceDelete ? ' --force-delete' : ''}
          </span>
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
  );
}
