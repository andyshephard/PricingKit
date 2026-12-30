// The Google Play offer Edit dialog (PRI-250): the form -> plan request
// helpers, the card's Edit / Activate / Deactivate buttons (none on an
// unreadable offer), and the dialog's preview -> review -> apply wiring.
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { Harness, find, findAll, textOf, type ElementLike } from '@/components/__tests__/fixtures/hook-harness';
import { PRODUCT, retentionOfferResource, twoPhaseOfferResource } from '@/lib/adapters/__tests__/fake-play-offers';
import { parsePlayOffer } from '@/lib/google-play/offers';
import type { OfferPlanEntry, PlayOfferState } from '@/lib/pricing';

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>();
  const { hooks } = await import('@/components/__tests__/fixtures/hook-harness');
  return { ...actual, ...hooks, default: { ...actual, ...hooks } };
});

const planMutation = { mutate: vi.fn(), reset: vi.fn(), data: undefined as unknown, isPending: false, error: null as Error | null };
const applyMutation = { mutate: vi.fn(), reset: vi.fn(), data: undefined as unknown, isPending: false, error: null as (Error & { run?: unknown }) | null };
vi.mock('@/hooks/use-play-subscription-offers', () => ({
  usePlaySubscriptionOffers: vi.fn(),
  usePlanPlayOffer: () => planMutation,
  useApplyPlayOfferPlan: () => applyMutation,
}));

const { editRequest, initialEditForm, phaseRuleTypes, playOfferReviewChanges, removedTags } = await import('../play-offer-edit');
const { OfferItem } = await import('../play-subscription-offers');
const { PlayOfferEditDialog } = await import('../play-offer-edit-dialog');
const { Button } = await import('@/components/ui/button');
const { ReviewDialog } = await import('@/components/pricing/review-dialog');

const retention = parsePlayOffer(retentionOfferResource(), { productId: PRODUCT, basePlanId: 'annual' });
const twoPhase = parsePlayOffer(twoPhaseOfferResource(), { productId: PRODUCT, basePlanId: 'annual' });
const state = (o: typeof retention): PlayOfferState => o.play!.offer;

beforeEach(() => {
  planMutation.mutate.mockReset();
  planMutation.reset.mockReset();
  applyMutation.mutate.mockReset();
  applyMutation.reset.mockReset();
  planMutation.data = undefined;
  applyMutation.data = undefined;
  applyMutation.error = null;
});

describe('Play offer edit form', () => {
  it('starts from the offer: phases kept, its tags, eligibility and times; sends nothing but tags and eligibility', () => {
    const form = initialEditForm(state(retention));
    expect(form.tags).toBe('rc-customer-center, rc-ignore-offer');
    expect(editRequest(state(retention), 'annual', form)).toEqual({
      request: { action: 'edit', basePlanId: 'annual', offerId: 'annual-half-off', tags: ['rc-customer-center', 'rc-ignore-offer'], targeting: { type: 'developerDetermined' } },
    });
  });

  it('turns phase rules, added regions and changed times into the request', () => {
    const form = initialEditForm(state(retention));
    form.phases[0] = { ...form.phases[0], type: 'play.relativeDiscount', percentOff: '40' };
    form.addRegions = 'de, fr';
    form.endTime = '2030-06-01T00:00:00Z';
    form.targeting = { ...form.targeting, type: 'acquisition', scope: 'thisSubscription' };
    const built = editRequest(state(retention), 'annual', form);
    expect(built).toMatchObject({
      request: {
        phases: [{ type: 'play.relativeDiscount', fraction: '0.4' }],
        addRegions: ['DE', 'FR'],
        endTime: '2030-06-01T00:00:00Z',
        targeting: { type: 'acquisition', scope: 'thisSubscription' },
      },
    });
    expect(built).not.toHaveProperty('request.startTime');
  });

  it('starts per-region tables empty, sends only what is typed, and refuses bad amounts', () => {
    const offer = state(twoPhase);
    const form = initialEditForm(offer);
    expect(form.phases.map((p) => p.amounts)).toEqual([{}, {}]);
    expect(phaseRuleTypes(offer.phases[0])).toEqual(['keep', 'free']);
    form.phases[1] = { ...form.phases[1], type: 'fixed', amounts: { US: '1.99', GB: '' } };
    expect(editRequest(offer, 'annual', form)).toMatchObject({ request: { phases: [{ type: 'keep' }, { type: 'fixed', prices: { US: '1.99' } }] } });
    form.phases[1].amounts.US = 'abc';
    expect(editRequest(offer, 'annual', form)).toEqual({ error: 'Phase 2: US: "abc" is not an amount such as 4.99' });
  });

  it('never sends an amount off as an offer price when the pricing type changes (PRI-254 review)', () => {
    const offer = {
      kind: 'play.offer',
      key: 'two-off',
      state: 'ACTIVE',
      phases: [
        {
          duration: 'P1M',
          recurrenceCount: 3,
          regions: { GB: { type: 'absoluteDiscount', currency: 'GBP', amount: '2.00' }, US: { type: 'absoluteDiscount', currency: 'USD', amount: '2.00' } },
        },
      ],
      targeting: { type: 'developerDetermined' },
      tags: [],
      regions: { GB: { newSubscriberAvailability: true }, US: { newSubscriberAvailability: true } },
    } as unknown as PlayOfferState;
    const form = initialEditForm(offer);
    form.phases[0] = { ...form.phases[0], type: 'fixed', amounts: { ...form.phases[0].amounts, GB: '3.99' } };
    const built = editRequest(offer, 'monthly', form) as { request: { phases: Array<{ prices?: Record<string, string> }> } };
    expect(built.request.phases[0].prices).toEqual({ GB: '3.99' });
    // And the other way: a price is never sent as an amount off
    const priced = state(twoPhase);
    const other = initialEditForm(priced);
    other.phases[1] = { ...other.phases[1], type: 'play.absoluteDiscount', amounts: { ...other.phases[1].amounts, GB: '0.50' } };
    expect(editRequest(priced, 'annual', other)).toMatchObject({ request: { phases: [{ type: 'keep' }, { type: 'play.absoluteDiscount', amounts: { GB: '0.5' } }] } });
  });

  it('never re-sends an old-currency price for a region Play moved to a new currency', () => {
    const base = state(retention);
    const offer: PlayOfferState = {
      ...base,
      phases: [{ ...base.phases[0], regions: { ...base.phases[0].regions, AR: { type: 'price', currency: 'ARS', amount: '9999' } } }],
      regions: { ...base.regions, AR: { newSubscriberAvailability: true } },
    };
    const form = initialEditForm(offer);
    form.phases[0] = { ...form.phases[0], type: 'fixed', amounts: { ...form.phases[0].amounts, US: '24.99' } };
    expect(editRequest(offer, 'annual', form)).toMatchObject({ request: { phases: [{ type: 'fixed', prices: { US: '24.99' } }] } });
    expect((editRequest(offer, 'annual', form) as { request: { phases: Array<{ prices: Record<string, string> }> } }).request.phases[0].prices).not.toHaveProperty('AR');
  });

  it('clears a time with an empty field, and lists tags being removed', () => {
    const offer = { ...state(retention), endTime: '2030-06-01T00:00:00Z' };
    const form = initialEditForm(offer);
    form.endTime = '';
    form.tags = 'rc-customer-center';
    expect(editRequest(offer, 'annual', form)).toMatchObject({ request: { endTime: null } });
    expect(removedTags(offer, form)).toEqual(['rc-ignore-offer']);
  });

  it('sends a strategy phase (shared offer pricing picker, PRI-257) and rounding on percent / fixed only when chosen', () => {
    const offer = state(retention);
    const form = initialEditForm(offer);
    expect(phaseRuleTypes(offer.phases[0])).toContain('strategy');
    expect(form.phases[0].strategy).toMatchObject({ strategy: 'ppp', rounding: 'nearest-99' });
    form.phases[0] = { ...form.phases[0], type: 'strategy', strategy: { ...form.phases[0].strategy, strategy: 'custom', baseTerritory: 'US', baseAmount: '30', multipliers: 'GB=0.9' } };
    expect(editRequest(offer, 'annual', form)).toMatchObject({
      request: { phases: [{ type: 'strategy', strategy: 'custom', base: { territory: 'US', amount: '30' }, rounding: 'nearest-99', multipliers: { GB: '0.9' } }] },
    });
    form.phases[0] = { ...form.phases[0], strategy: { ...form.phases[0].strategy, multipliers: '' } };
    expect(editRequest(offer, 'annual', form)).toEqual({ error: expect.stringMatching(/^Phase 1: Custom multipliers/) });
    form.phases[0] = { ...form.phases[0], type: 'percentOfCurrent', percent: '40' };
    expect(editRequest(offer, 'annual', form)).toMatchObject({ request: { phases: [{ type: 'percentOfCurrent', percent: '40' }] } });
    expect((editRequest(offer, 'annual', form) as { request: { phases: object[] } }).request.phases[0]).not.toHaveProperty('rounding');
    form.phases[0] = { ...form.phases[0], rounding: 'round-up' };
    expect(editRequest(offer, 'annual', form)).toMatchObject({ request: { phases: [{ type: 'percentOfCurrent', percent: '40', rounding: 'round-up' }] } });
  });

  it('review rows of a strategy phase say how each region was priced and mark PPP fills', () => {
    const entry = {
      strategy: {
        strategy: 'custom',
        base: { territory: 'US', amount: '30' },
        filled: { JP: '0.6' },
        pppPastLimit: [],
        needsStoreRates: [],
        referenceData: [],
        phase: 1,
        territories: { JP: { multiplier: '0.6', source: 'ppp-fill', exchangeRateSource: 'fallback' }, GB: { multiplier: '0.9', source: 'custom', exchangeRateSource: 'spec' } },
      },
      play: {
        rows: [{ region: 'JP', phase: 1, currency: 'JPY', exactTarget: '2700', flags: [] }],
        changes: [
          { region: 'JP', phase: 1, before: { type: 'price', currency: 'JPY', amount: '3000' }, after: { type: 'price', currency: 'JPY', amount: '2700' } },
          { region: 'GB', phase: 1, before: { type: 'price', currency: 'GBP', amount: '20' }, after: { type: 'price', currency: 'GBP', amount: '19.99' } },
        ],
      },
    } as unknown as OfferPlanEntry;
    const [jp, gb] = playOfferReviewChanges(entry, 1);
    expect(jp).toMatchObject({ note: 'PPP fill', detail: 'computed 2700 JPY · ×0.6 (PPP fill) · rate from built-in fallback rates' });
    expect(gb).toMatchObject({ detail: '×0.9 (your table)' });
    expect(gb).not.toHaveProperty('note');
  });

  it('review rows label phases and count only same-currency prices', () => {
    const entry = {
      play: {
        changes: [
          { region: 'US', phase: 2, before: { type: 'price', currency: 'USD', amount: '2.99' }, after: { type: 'price', currency: 'USD', amount: '1.99' } },
          { region: 'GB', phase: 2, before: { type: 'absoluteDiscount', currency: 'GBP', amount: '1' }, after: { type: 'relativeDiscount', fraction: '0.5' } },
        ],
      },
    } as unknown as OfferPlanEntry;
    expect(playOfferReviewChanges(entry, 2)).toEqual([
      { id: 'US-2', label: 'US · phase 2', before: '2.99 USD', after: '1.99 USD', beforeAmount: 2.99, afterAmount: 1.99 },
      { id: 'GB-2', label: 'GB · phase 2', before: '1 GBP off', after: '50% off', beforeAmount: null, afterAmount: null },
    ]);
  });
});

const buttonsOf = (tree: unknown) => findAll(tree, (el) => el.type === 'button').map(textOf);

describe('Play offer card actions', () => {
  it('offers Edit and Deactivate on a readable active offer, and opens the dialog', () => {
    const harness = new Harness(OfferItem, { offer: retention, productId: PRODUCT }).render();
    expect(buttonsOf(harness.tree)).toEqual(['Show regions', 'Edit', 'Deactivate']);
    const edit = find(harness.tree, (el) => el.type === 'button' && textOf(el) === 'Edit');
    harness.act(() => (edit.props.onClick as () => void)());
    const dialog = find(harness.tree, (el) => el.type === PlayOfferEditDialog);
    expect(dialog.props).toMatchObject({ productId: PRODUCT, offer: retention, action: 'edit', open: true });
  });

  it('offers Activate on a draft', () => {
    expect(buttonsOf(new Harness(OfferItem, { offer: twoPhase, productId: PRODUCT }).render().tree)).toEqual(['Show regions', 'Edit', 'Activate']);
  });

  it('keeps an unreadable offer view-only and says why', () => {
    const unreadable = parsePlayOffer({ ...retentionOfferResource(), unexpectedField: true }, { productId: PRODUCT, basePlanId: 'annual' });
    expect(unreadable.problems?.length).toBeGreaterThan(0);
    const tree = new Harness(OfferItem, { offer: unreadable, productId: PRODUCT }).render().tree;
    expect(buttonsOf(tree)).toEqual(['Show regions']);
    expect(textOf(tree)).toContain("View only: PricingKit doesn't change an offer it can't read exactly");
  });
});

describe('Play offer edit dialog', () => {
  const props = { productId: PRODUCT, offer: retention, action: 'edit' as const, open: true, onOpenChange: vi.fn() };
  const preview = (tree: unknown) => find(tree, (el) => el.type === Button && textOf(el).includes('Preview'));
  const input = (tree: unknown, id: string) => find(tree, (el) => (el.props as { id?: string }).id === id);

  it('plans what the form says, and a changed form drops the preview', () => {
    const harness = new Harness(PlayOfferEditDialog, props).render();
    const phase = find(harness.tree, (el) => (el.props as { index?: number }).index === 0 && typeof (el.props as { onChange?: unknown }).onChange === 'function');
    harness.act(() => (phase.props.onChange as (f: unknown) => void)({ ...(phase.props.form as object), type: 'play.relativeDiscount', percentOff: '30' }));
    planMutation.reset.mockClear();
    harness.act(() => (input(harness.tree, 'play-offer-tags').props.onChange as (e: unknown) => void)({ target: { value: 'rc-customer-center, rc-ignore-offer, promo' } }));
    expect(planMutation.reset).toHaveBeenCalled();
    (preview(harness.tree).props.onClick as () => void)();
    expect(planMutation.mutate).toHaveBeenCalledWith({
      action: 'edit',
      basePlanId: 'annual',
      offerId: 'annual-half-off',
      phases: [{ type: 'play.relativeDiscount', fraction: '0.3' }],
      tags: ['rc-customer-center', 'rc-ignore-offer', 'promo'],
      targeting: { type: 'developerDetermined' },
    });
  });

  it('plans a strategy phase from the shared picker fields', () => {
    const harness = new Harness(PlayOfferEditDialog, props).render();
    const phase = () => find(harness.tree, (el) => (el.props as { index?: number }).index === 0 && typeof (el.props as { onChange?: unknown }).onChange === 'function');
    const form = phase().props.form as { strategy: object };
    harness.act(() => (phase().props.onChange as (f: unknown) => void)({ ...form, type: 'strategy', strategy: { ...form.strategy, strategy: 'bigmac', baseTerritory: 'GB', baseAmount: '20' } }));
    (preview(harness.tree).props.onClick as () => void)();
    expect(planMutation.mutate.mock.calls[0][0]).toMatchObject({ phases: [{ type: 'strategy', strategy: 'bigmac', base: { territory: 'GB', amount: '20' }, rounding: 'nearest-99' }] });
  });

  it('asks for consent before removing a tag, and sends it', () => {
    const harness = new Harness(PlayOfferEditDialog, props).render();
    harness.act(() => (input(harness.tree, 'play-offer-tags').props.onChange as (e: unknown) => void)({ target: { value: 'rc-customer-center' } }));
    expect(textOf(harness.tree)).toContain('Remove tag rc-ignore-offer');
    const consent = find(harness.tree, (el) => (el.props as { 'aria-label'?: string })['aria-label'] === 'Remove tags');
    harness.act(() => (consent.props.onCheckedChange as (v: boolean) => void)(true));
    (preview(harness.tree).props.onClick as () => void)();
    expect(planMutation.mutate.mock.calls[0][0]).toMatchObject({ tags: ['rc-customer-center'], allowTagRemoval: true });
  });

  it('shows the preview rows and warnings, then applies the reviewed plan with its hash and base plan', () => {
    const changeSet = { id: 'offer-edit-1', ops: [{ id: 'op-0001', kind: 'updateOfferPrices' }], warnings: [{ opId: 'op-0001', message: 'GB: raised' }] };
    planMutation.data = {
      changeSet,
      hash: 'a'.repeat(32),
      entry: {
        key: 'annual-half-off',
        refusals: [],
        warnings: ["GB: GBP 0.01 is below Google Play's minimum"],
        play: {
          rows: [{ region: 'GB', currency: 'GBP', basePrice: '49.99', proratedBase: '49.99', offerPrice: '0.5', estimated: false, discountPercent: '99', flags: [{ code: 'RAISED_TO_STORE_MINIMUM', severity: 'warning', message: 'raised to the minimum' }] }],
          changes: [{ region: 'GB', phase: 1, before: { type: 'relativeDiscount', fraction: '0.5' }, after: { type: 'price', currency: 'GBP', amount: '0.5' } }],
          tagChanges: { added: [], removed: [] },
          timeChanges: [],
        },
      },
    };
    const harness = new Harness(PlayOfferEditDialog, props).render();
    expect(textOf(harness.tree)).toContain("GB: GBP 0.01 is below Google Play's minimum");
    const table = find(harness.tree, (el) => Array.isArray((el.props as { rows?: unknown }).rows));
    expect(table.props).toMatchObject({ phaseCount: 1, rows: [{ region: 'GB', flags: [{ code: 'RAISED_TO_STORE_MINIMUM' }] }] });
    expect(textOf(harness.tree)).toContain('Update prices');
    const review = find(harness.tree, (el) => el.type === ReviewDialog) as ElementLike;
    expect((review.props.changes as unknown[]).length).toBe(1);
    expect(review.props.applyDisabled).toBe(false);
    (review.props.onApply as () => void)();
    expect(applyMutation.mutate.mock.calls[0][0]).toEqual({ basePlanId: 'annual', changeSet, confirm: 'a'.repeat(32) });
  });

  it('shows the run with the CLI resume and undo commands, also from a refused token answer', () => {
    planMutation.data = { changeSet: { id: 'offer-edit-1', ops: [{ id: 'op-0001', kind: 'updateOffer' }] }, hash: 'b'.repeat(32), entry: { key: 'annual-half-off', refusals: [], warnings: [] } };
    applyMutation.error = Object.assign(new Error('401: Unauthorized'), { run: { status: 'incomplete', ops: [{ opId: 'op-0001', status: 'failed', error: { message: 'refused' } }] } });
    const tree = new Harness(PlayOfferEditDialog, props).render().tree;
    expect(textOf(tree)).toContain('Incomplete');
    expect(textOf(tree)).toContain(`pricingkit apply offer-edit-1.json --confirm ${'b'.repeat(32)} --resume offer-edit-1.run.json`);
    expect(textOf(tree)).toContain('pricingkit undo offer-edit-1.json offer-edit-1.run.json');
  });

  it('plans activate and deactivate without a form', () => {
    const harness = new Harness(PlayOfferEditDialog, { ...props, action: 'deactivate' as const }).render();
    expect(findAll(harness.tree, (el) => (el.props as { id?: string }).id === 'play-offer-tags')).toEqual([]);
    (preview(harness.tree).props.onClick as () => void)();
    expect(planMutation.mutate).toHaveBeenCalledWith({ action: 'deactivate', basePlanId: 'annual', offerId: 'annual-half-off' });
  });
});
