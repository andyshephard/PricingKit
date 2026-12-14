import { describe, it, expect } from 'vitest';
import { bulkWriteOutcome } from '../bulk-outcome';

const ok = { id: 'coins_100', success: true, committed: true };
const refusedItem = { id: 'coins_200', success: false, committed: false, error: 'Google Play refused the access token. Connect again if this keeps happening.' };
const skipped = { id: 'coins_300', success: false, committed: false, error: 'Skipped: Google Play refused the access token' };

describe('bulkWriteOutcome', () => {
  it('shows the results of a run Google refused partway (401 STORE_REFUSED_TOKEN) and says what was written', () => {
    const outcome = bulkWriteOutcome(
      401,
      { error: 'Google Play refused the access token. Connect again if this keeps happening.', code: 'STORE_REFUSED_TOKEN', committed: 1, results: [ok, refusedItem, skipped] },
      'item'
    );
    expect(outcome).toEqual({
      results: [ok, refusedItem, skipped],
      duplicates: [],
      level: 'error',
      message: 'Google Play refused the access token. Connect again if this keeps happening. 1 item was updated before that; the rest were not.',
      refresh: true,
    });
  });

  it('says nothing was updated when the refusal came before any write', () => {
    const outcome = bulkWriteOutcome(401, { error: 'refused.', code: 'STORE_REFUSED_TOKEN', committed: 0, results: [refusedItem] }, 'base plan');
    expect(outcome).toMatchObject({ level: 'error', message: 'refused. No base plans were updated.', refresh: false });
  });

  it('treats any other failure (a 401 without results, a precheck, a 500) as an error message only', () => {
    expect(bulkWriteOutcome(401, { error: 'refused', code: 'STORE_REFUSED_TOKEN' }, 'item')).toEqual({ error: 'refused' });
    expect(bulkWriteOutcome(401, { error: 'expired', code: 'TOKEN_EXPIRED', results: [] }, 'item')).toEqual({ error: 'expired' });
    expect(bulkWriteOutcome(500, {}, 'item')).toEqual({ error: 'Bulk update failed' });
  });

  it('keeps the existing messages for a 200 answer', () => {
    expect(bulkWriteOutcome(200, { successful: 0, failed: 2, results: [] }, 'item')).toMatchObject({ level: 'error', message: 'No items were updated (2 failed)', refresh: false });
    expect(bulkWriteOutcome(200, { successful: 2, failed: 1, skippedRegions: 1, results: [] }, 'item')).toMatchObject({
      level: 'warning',
      message: 'Updated 2 items, 1 failed, 1 region skipped',
      refresh: true,
    });
    expect(bulkWriteOutcome(200, { successful: 2, failed: 0, skippedRegions: 3, results: [] }, 'base plan')).toMatchObject({
      level: 'warning',
      message: 'Updated 2 base plans, 3 regions skipped',
    });
    expect(bulkWriteOutcome(200, { successful: 2, failed: 0, results: [] }, 'item')).toMatchObject({ level: 'success', message: 'Successfully updated 2 items' });
  });
});
