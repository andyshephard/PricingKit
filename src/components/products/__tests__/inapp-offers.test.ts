import { describe, it, expect, vi } from 'vitest';
import { Harness, findAll, textOf } from '@/components/__tests__/fixtures/hook-harness';
import type { ApplyRun, ChangeSet, InAppOfferPlanEntry, StoreOffer } from '@/lib/pricing';
import {
  emptyInAppOfferForm,
  inAppOfferCreateRequest,
  inAppOfferFormProblems,
  inAppOfferReviewChanges,
  inAppOfferStateChange,
  inAppUndoNeedsForce,
  summarizeInAppOffer,
} from '../inapp-offer-form';
import { playInAppPlanBodySchema, appleInAppPlanBodySchema } from '@/app/api/_lib/inapp-offers';

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>();
  const { hooks } = await import('@/components/__tests__/fixtures/hook-harness');
  return { ...actual, ...hooks, default: { ...actual, ...hooks } };
});
vi.mock('@/hooks/use-inapp-offers', () => ({ useInAppOffers: vi.fn(), usePlanInAppOffer: vi.fn(), useApplyInAppOfferPlan: vi.fn() }));

const { InAppOfferItem } = await import('../inapp-offers-card');

function playOffer(state: 'ACTIVE' | 'DRAFT' | 'INACTIVE', extra: Partial<StoreOffer> = {}): StoreOffer {
  return {
    kind: 'play.oneTimeOffer' as StoreOffer['kind'],
    storeId: 'spring',
    key: 'spring',
    mode: null,
    duration: null,
    prices: {},
    inApp: {
      productId: 'coins100',
      purchaseOptionId: 'buy',
      offer: {
        kind: 'play.oneTimeOffer',
        key: 'spring',
        state,
        tags: [],
        redemptionLimit: 3,
        endTime: '2027-01-31T00:00:00Z',
        regions: {
          US: { availability: 'AVAILABLE', price: { type: 'absoluteDiscount', currency: 'USD', amount: '1.25' } },
          GB: { availability: 'AVAILABLE', price: { type: 'relativeDiscount', fraction: '0.25' } },
        },
      },
    },
    ...extra,
  };
}

function appleCode(active: boolean, extra: Partial<StoreOffer> = {}): StoreOffer {
  const prices = { US: { currency: 'USD', amount: '0.99', pricePointId: 'p1' } };
  return {
    kind: 'apple.iapOfferCode' as StoreOffer['kind'],
    storeId: '900',
    key: 'Spring sale',
    mode: null,
    duration: null,
    prices,
    inApp: { productId: '6400000001', offer: { kind: 'apple.iapOfferCode', key: 'Spring sale', eligibilities: ['NON_SPENDER'], active, prices } },
    ...extra,
  };
}

const buttons = (tree: unknown) => findAll(tree, (el) => el.type === 'button').map(textOf);

describe('in-app offer create form', () => {
  it('asks for an ID, a percent below 100 and (App Store) eligibilities', () => {
    const form = { ...emptyInAppOfferForm(), eligibilities: [] };
    expect(inAppOfferFormProblems(form, 'google').join(' ')).toMatch(/offer ID.*percentage/);
    expect(inAppOfferFormProblems(form, 'apple').join(' ')).toMatch(/offer code name.*percentage.*at least one group/);
    expect(inAppOfferFormProblems({ ...form, id: 'Spring Sale', percent: '75' }, 'google')).toEqual([expect.stringMatching(/lower-case/)]);
    expect(inAppOfferFormProblems({ ...form, id: 'spring', percent: '100' }, 'google')).toEqual([expect.stringMatching(/below 100/)]);
    expect(inAppOfferFormProblems({ ...form, id: 'spring', percent: '75', endTime: 'tomorrow', redemptionLimit: '51' }, 'google')).toHaveLength(2);
    expect(inAppOfferFormProblems({ ...form, id: 'spring', percent: '75', endTime: '2027-01-31T00:00:00Z', redemptionLimit: '5' }, 'google')).toEqual([]);
  });

  it('builds bodies the plan routes accept: percent of current, floor snap, per-purchase', () => {
    const play = inAppOfferCreateRequest({ ...emptyInAppOfferForm(), id: ' spring ', percent: '75', state: 'DRAFT', endTime: '2027-01-31T00:00:00Z', redemptionLimit: '5' }, 'google');
    expect(play).toEqual({ action: 'create', id: 'spring', pricing: { type: 'percentOfCurrent', percent: '75', snap: 'floor' }, state: 'DRAFT', endTime: '2027-01-31T00:00:00Z', redemptionLimit: 5 });
    expect(playInAppPlanBodySchema.safeParse(play).success).toBe(true);
    const apple = inAppOfferCreateRequest({ ...emptyInAppOfferForm(), id: 'Spring sale', percent: '50', eligibilities: ['CHURNED_SPENDER', 'NON_SPENDER'] }, 'apple');
    expect(apple).toEqual({ action: 'create', id: 'Spring sale', pricing: { type: 'percentOfCurrent', percent: '50', snap: 'floor' }, eligibilities: ['NON_SPENDER', 'CHURNED_SPENDER'] });
    expect(appleInAppPlanBodySchema.safeParse(apple).success).toBe(true);
  });
});

describe('in-app offer review', () => {
  const entry = {
    key: 'spring',
    action: 'create',
    before: null,
    after: null,
    rows: [
      { territory: 'US', currency: 'USD', currentPrice: '4.99', target: '3.7425', offerPrice: '3.74', discount: '1.25', flags: [] },
      { territory: 'JP', currency: 'JPY', currentPrice: null, target: null, offerPrice: null, flags: ['CURRENCY_MISMATCH'] },
    ],
  } as unknown as InAppOfferPlanEntry;

  it('lists each priced territory with its amount off, and leaves out unpriced ones', () => {
    expect(inAppOfferReviewChanges(entry)).toEqual([{ id: 'US', label: 'US', before: '4.99 USD', after: '3.74 USD', beforeAmount: 4.99, afterAmount: 3.74, note: '1.25 USD off' }]);
  });

  it('shows a lifecycle change as state before -> after', () => {
    const offer = playOffer('ACTIVE').inApp!.offer;
    expect(inAppOfferStateChange({ ...entry, before: offer, after: { ...offer, state: 'INACTIVE' } } as InAppOfferPlanEntry)).toMatchObject({ before: 'ACTIVE', after: 'INACTIVE' });
    const code = appleCode(true).inApp!.offer;
    expect(inAppOfferStateChange({ ...entry, before: code, after: { ...code, active: false } } as InAppOfferPlanEntry)).toMatchObject({ before: 'Active', after: 'Inactive' });
  });

  it('says undo needs --force-delete only for a Play draft create or an unfinished Play create', () => {
    const op = (platform: 'google' | 'apple', state: string) => ({ id: 'op-1', kind: 'createOffer', target: { product: { platform }, offer: { kind: 'x', key: 'spring' } }, after: { state } });
    const plan = (o: unknown) => ({ ops: [o] }) as unknown as ChangeSet;
    const run = (status: string) => ({ ops: [{ opId: 'op-1', status }] }) as unknown as ApplyRun;
    expect(inAppUndoNeedsForce(plan(op('google', 'DRAFT')), run('ok'))).toBe(true);
    expect(inAppUndoNeedsForce(plan(op('google', 'ACTIVE')), run('ok'))).toBe(false);
    expect(inAppUndoNeedsForce(plan(op('google', 'ACTIVE')), run('failed'))).toBe(true);
    expect(inAppUndoNeedsForce(plan(op('apple', 'ACTIVE')), run('failed'))).toBe(false);
  });
});

describe('in-app offer card', () => {
  it('summarises a Play offer and offers Deactivate only while active', () => {
    const s = summarizeInAppOffer(playOffer('ACTIVE'));
    expect(s.details).toEqual(['2 regions', 'Redemption limit: 3', 'Ends 2027-01-31T00:00:00Z']);
    expect(s.prices).toEqual([
      { territory: 'GB', text: '25% off' },
      { territory: 'US', text: '1.25 USD off' },
    ]);
    expect(buttons(new Harness(InAppOfferItem, { offer: playOffer('ACTIVE'), onAction: vi.fn() }).render().tree)).toEqual(['Show prices', 'Deactivate']);
    expect(buttons(new Harness(InAppOfferItem, { offer: playOffer('DRAFT'), onAction: vi.fn() }).render().tree)).toEqual(['Show prices', 'Activate']);
  });

  it('summarises an App Store offer code with its eligibilities and prices', () => {
    const s = summarizeInAppOffer(appleCode(false));
    expect(s).toMatchObject({ status: 'Inactive', canActivate: true, canDeactivate: false, prices: [{ territory: 'US', text: '0.99 USD' }] });
    expect(s.details[0]).toBe('For: Customers who never bought it');
  });

  it('makes an offer with read problems view-only', () => {
    const offer = appleCode(true, { problems: ['unknown attribute "foo"'] });
    const h = new Harness(InAppOfferItem, { offer, onAction: vi.fn() }).render();
    expect(buttons(h.tree)).toEqual(['Show prices']);
    expect(textOf(h.tree)).toMatch(/View only/);
    expect(textOf(h.tree)).toContain('unknown attribute "foo"');
  });

  it('opens the lifecycle dialog for the offer it was clicked on', () => {
    const onAction = vi.fn();
    const tree = new Harness(InAppOfferItem, { offer: playOffer('ACTIVE'), onAction }).render().tree;
    const deactivate = findAll(tree, (el) => el.type === 'button' && textOf(el) === 'Deactivate')[0];
    (deactivate.props as { onClick: () => void }).onClick();
    expect(onAction).toHaveBeenCalledWith({ action: 'deactivate', offer: 'spring' });
  });
});
