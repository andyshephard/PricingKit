/**
 * What the bulk modal shows for a /api/bulk write answer. Pure, so it is
 * tested without rendering the modal.
 *
 * Google refusing the access token partway through answers 401
 * STORE_REFUSED_TOKEN with the run's per-item results in the body (apiFetch
 * has already shown the Connect prompt; a write is never retried on it): the
 * results are still shown, so the user sees what was written before the
 * refusal.
 */

export const STORE_REFUSED_TOKEN = 'STORE_REFUSED_TOKEN';

export interface BulkWriteBody<R, D> {
  error?: string;
  code?: string;
  results?: R[];
  duplicates?: D[];
  successful?: number;
  failed?: number;
  committed?: number;
  skippedRegions?: number;
}

export type BulkWriteOutcome<R, D> =
  | {
      results: R[];
      duplicates: D[];
      level: 'success' | 'warning' | 'error';
      message: string;
      /** Something was written: refresh the list */
      refresh: boolean;
    }
  | { error: string };

const plural = (n: number, word: string) => `${n} ${word}${n !== 1 ? 's' : ''}`;

export function bulkWriteOutcome<R, D>(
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
  const base = { results: body.results, duplicates };

  // Never report "Successfully updated 0 items"
  if (successful === 0) return { ...base, level: 'error', message: `No ${unit}s were updated (${failed} failed${skippedNote})`, refresh: false };
  if (failed > 0) return { ...base, level: 'warning', message: `Updated ${successful} ${unit}s, ${failed} failed${skippedNote}`, refresh: true };
  if (skippedRegions > 0) return { ...base, level: 'warning', message: `Updated ${successful} ${unit}s${skippedNote}`, refresh: true };
  return { ...base, level: 'success', message: `Successfully updated ${successful} ${unit}s`, refresh: true };
}
