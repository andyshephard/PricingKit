import { describe, it, expect } from 'vitest';
import { bulkWriteOutcome, changedSinceReview, reviewRequestItems, reviewRowId, reviewContext } from '../bulk-outcome';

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
      review: [],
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
    expect(bulkWriteOutcome(200, { successful: 2, failed: 0, results: [] }, 'item')).toMatchObject({ level: 'success', message: 'Successfully updated 2 items', review: [] });
  });

  it('turns items held back because prices changed since the review into a re-review, never a dropped region', () => {
    const held = { id: 'premium', basePlanId: 'monthly', success: false, committed: false, needsReview: true, code: 'PRICE_CHANGED', error: 'PRICE_CHANGED: ...' };
    const failedItem = { id: 'premium', basePlanId: 'yearly', success: false, committed: false, error: 'Base plan not found' };
    expect(bulkWriteOutcome(200, { successful: 1, failed: 2, committed: 1, needsReview: 1, results: [ok, held, failedItem] }, 'base plan')).toEqual({
      results: [ok, held, failedItem],
      duplicates: [],
      review: [{ id: 'premium', basePlanId: 'monthly' }],
      level: 'warning',
      message: 'Updated 1 base plan, 1 failed. Prices changed since the review for 1 base plan: nothing was written for it yet, review it again.',
      refresh: true,
    });
    expect(bulkWriteOutcome(200, { successful: 0, failed: 2, needsReview: 2, results: [{ ...held, id: 'a', basePlanId: undefined }, { ...held, id: 'b', basePlanId: undefined }] }, 'item')).toMatchObject({
      review: [{ id: 'a' }, { id: 'b' }],
      level: 'warning',
      message: 'Prices changed since the review for 2 items: nothing was written for them yet, review them again.',
      refresh: false,
    });
  });
});

describe('re-review helpers', () => {
  it('asks the dry run again for exactly the held-back items (base plans by id)', () => {
    expect(reviewRequestItems([{ id: 'coins_100' }], 'product')).toEqual([{ type: 'product', id: 'coins_100' }]);
    expect(reviewRequestItems([{ id: 'premium', basePlanId: 'monthly' }], 'subscription')).toEqual([{ type: 'subscription', id: 'premium', basePlanId: 'monthly' }]);
  });

  it('marks the regions whose current price differs from the one last reviewed, or that were not reviewed', () => {
    const fresh = [
      {
        id: 'premium',
        basePlanId: 'monthly',
        success: true,
        changes: [
          { regionCode: 'US', oldPrice: 'USD 12', newPrice: 'USD 13.2' },
          { regionCode: 'GB', oldPrice: 'GBP 9', newPrice: 'GBP 9.9' },
          { regionCode: 'JP', oldPrice: 'JPY 1234', newPrice: 'JPY 1357' },
        ],
      },
    ];
    const marks = changedSinceReview(fresh, { 'premium/monthly': { US: 'USD 11', GB: 'GBP 9' } });
    expect([...marks]).toEqual([
      [reviewRowId(fresh[0], 'US'), 'Changed since review (was USD 11)'],
      [reviewRowId(fresh[0], 'JP'), 'New since review'],
    ]);
    expect(reviewRowId({ id: 'coins_100' }, 'US')).toBe('coins_100//US');
  });
});

describe('reviewContext', () => {
  it('describes what the preview was asked for, not the page selection a write cleared', () => {
    expect(reviewContext([{ id: 'a' }, { id: 'b' }], 'product')).toBe('2 selected products');
    expect(reviewContext([{ id: 'a' }], 'product')).toBe('1 selected product');
    expect(reviewContext([{ id: 's' }], 'subscription')).toBe('1 selected subscription (every base plan)');
    expect(reviewContext([{ id: 's', basePlanId: 'monthly' }, { id: 't', basePlanId: 'yearly' }], 'subscription')).toBe('2 base plans (s · monthly, t · yearly)');
    expect(reviewContext([{ id: 's', basePlanId: 'monthly' }], 'subscription')).toBe('1 base plan (s · monthly)');
  });
});
