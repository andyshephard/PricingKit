/**
 * What the bulk modal shows for a /api/bulk write answer. Pure, so it is
 * tested without rendering the modal.
 *
 * Google refusing the access token partway through answers 401
 * STORE_REFUSED_TOKEN with the run's per-item results in the body (apiFetch
 * has already shown the Connect prompt; a write is never retried on it): the
 * results are still shown, so the user sees what was written before the
 * refusal.
 *
 * An item whose prices changed since the review is held back by the route,
 * nothing written (`needsReview`, PRICE_CHANGED). The outcome lists those in
 * `review`; the modal previews them again (`reviewRequestItems`), marks the
 * regions that differ from the last review (`changedSinceReview`) and writes
 * them only once the review is confirmed. A region is never dropped.
 */

export const STORE_REFUSED_TOKEN = 'STORE_REFUSED_TOKEN';

/** What the outcome reads of a per-item result */
export interface BulkResultHead {
  id: string;
  basePlanId?: string;
  /** Held back, nothing written: its prices changed since the review */
  needsReview?: boolean;
}

/** An item (product, or subscription base plan) to preview and review again */
export interface ReviewAgain {
  id: string;
  basePlanId?: string;
}

export interface BulkWriteBody<R, D> {
  error?: string;
  code?: string;
  results?: R[];
  duplicates?: D[];
  successful?: number;
  failed?: number;
  committed?: number;
  skippedRegions?: number;
  needsReview?: number;
}

export type BulkWriteOutcome<R, D> =
  | {
      results: R[];
      duplicates: D[];
      /**
       * Items held back because their prices changed since the review
       * (`needsReview`): preview these again and show the review once more.
       * A region is never dropped for it.
       */
      review: ReviewAgain[];
      level: 'success' | 'warning' | 'error';
      message: string;
      /** Something was written: refresh the list */
      refresh: boolean;
    }
  | { error: string };

const plural = (n: number, word: string) => `${n} ${word}${n !== 1 ? 's' : ''}`;

/** Row id of one region of one item in the review list (matches the modal's rows) */
export function reviewRowId(r: { id: string; basePlanId?: string }, regionCode: string): string {
  return `${r.id}/${r.basePlanId ?? ''}/${regionCode}`;
}

/** expectedPrices key of an item: "<id>" or "<id>/<basePlanId>" */
export function bulkItemKey(r: { id: string; basePlanId?: string }): string {
  return r.basePlanId ? `${r.id}/${r.basePlanId}` : r.id;
}

/** The dry-run items for the held-back results: a subscription by its base plan, so only that base plan is previewed again */
export function reviewRequestItems(
  review: ReviewAgain[],
  type: 'product' | 'subscription'
): Array<{ type: 'product' | 'subscription'; id: string; basePlanId?: string }> {
  return review.map((r) => ({ type, id: r.id, ...(type === 'subscription' && r.basePlanId ? { basePlanId: r.basePlanId } : {}) }));
}

/**
 * The review dialog's context line, from the items the preview was asked for
 * (not the page's selection, which a write clears): "2 selected products",
 * "1 selected subscription (every base plan)", or in a second review of
 * held-back base plans "2 base plans (sub_a · monthly, sub_b · yearly)".
 */
export function reviewContext(items: Array<{ id: string; basePlanId?: string }>, type: 'product' | 'subscription'): string {
  const n = items.length;
  if (type === 'product') return `${n} selected ${n === 1 ? 'product' : 'products'}`;
  if (items.some((i) => i.basePlanId)) {
    return `${n} ${n === 1 ? 'base plan' : 'base plans'} (${items.map((i) => (i.basePlanId ? `${i.id} · ${i.basePlanId}` : i.id)).join(', ')})`;
  }
  return `${n} selected ${n === 1 ? 'subscription' : 'subscriptions'} (every base plan)`;
}

/**
 * Review rows to mark in the second review: regions whose current price is
 * not the one last reviewed ("Changed since review (was ...)"), or that the
 * last review didn't show ("New since review"). Keyed by `reviewRowId`.
 */
export function changedSinceReview(
  fresh: Array<{ id: string; basePlanId?: string; success: boolean; changes?: Array<{ regionCode: string; oldPrice: string }> }>,
  reviewed: Record<string, Record<string, string>>
): Map<string, string> {
  const marks = new Map<string, string>();
  for (const r of fresh) {
    if (!r.success) continue;
    const before = reviewed[bulkItemKey(r)] ?? {};
    for (const c of r.changes ?? []) {
      const was = before[c.regionCode];
      if (was === undefined) marks.set(reviewRowId(r, c.regionCode), 'New since review');
      else if (was !== c.oldPrice) marks.set(reviewRowId(r, c.regionCode), `Changed since review (was ${was})`);
    }
  }
  return marks;
}

export function bulkWriteOutcome<R extends BulkResultHead, D>(
  status: number,
  body: BulkWriteBody<R, D>,
  /** "item" or "base plan" */
  unit: string
): BulkWriteOutcome<R, D> {
  const duplicates = body.duplicates ?? [];

  if (status === 401 && body.code === STORE_REFUSED_TOKEN && Array.isArray(body.results)) {
    const committed = body.committed ?? 0;
    return {
      results: body.results,
      duplicates,
      // Nothing more is sent with a refused token; the Connect prompt comes first
      review: [],
      level: 'error',
      message: `${body.error ?? 'Google Play refused the access token.'} ${
        committed > 0 ? `${plural(committed, unit)} ${committed !== 1 ? 'were' : 'was'} updated before that; the rest were not.` : `No ${unit}s were updated.`
      }`,
      refresh: committed > 0,
    };
  }
  if (status < 200 || status > 299 || !Array.isArray(body.results)) return { error: body.error || 'Bulk update failed' };

  const successful = body.successful ?? 0;
  const failed = body.failed ?? 0;
  const skippedRegions = body.skippedRegions ?? 0;
  const skippedNote = skippedRegions > 0 ? `, ${plural(skippedRegions, 'region')} skipped` : '';
  const review: ReviewAgain[] = body.results
    .filter((r) => r.needsReview)
    .map((r) => ({ id: r.id, ...(r.basePlanId ? { basePlanId: r.basePlanId } : {}) }));
  const base = { results: body.results, duplicates, review };

  if (review.length > 0) {
    // Held back is not failed: these go back to the review, nothing dropped
    const otherFailed = Math.max(0, failed - review.length);
    const done =
      successful > 0
        ? `Updated ${plural(successful, unit)}${otherFailed > 0 ? `, ${otherFailed} failed` : ''}${skippedNote}. `
        : otherFailed > 0
          ? `${otherFailed} failed${skippedNote}. `
          : '';
    const them = review.length === 1 ? 'it' : 'them';
    return {
      ...base,
      level: 'warning',
      message: `${done}Prices changed since the review for ${plural(review.length, unit)}: nothing was written for ${them} yet, review ${them} again.`,
      refresh: successful > 0,
    };
  }

  // Never report "Successfully updated 0 items"
  if (successful === 0) return { ...base, level: 'error', message: `No ${unit}s were updated (${failed} failed${skippedNote})`, refresh: false };
  if (failed > 0) return { ...base, level: 'warning', message: `Updated ${successful} ${unit}s, ${failed} failed${skippedNote}`, refresh: true };
  if (skippedRegions > 0) return { ...base, level: 'warning', message: `Updated ${successful} ${unit}s${skippedNote}`, refresh: true };
  return { ...base, level: 'success', message: `Successfully updated ${successful} ${unit}s`, refresh: true };
}
