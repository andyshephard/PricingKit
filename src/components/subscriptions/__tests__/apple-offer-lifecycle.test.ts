import { describe, it, expect, vi, beforeEach } from 'vitest';
import { introOfferKey, planOfferLifecycle, type StoreOffer } from '@/lib/pricing';
import { Harness, find, findAll, textOf } from '@/components/__tests__/fixtures/hook-harness';

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>();
  const { hooks } = await import('@/components/__tests__/fixtures/hook-harness');
  return { ...actual, ...hooks, default: { ...actual, ...hooks } };
});

// The plan and apply mutations, with stable reset functions (the dialog resets both when the end date changes)
const plan = vi.hoisted(() => ({ mutate: vi.fn(), reset: vi.fn(), data: undefined as unknown, error: null as Error | null, isPending: false }));
const apply = vi.hoisted(() => ({ mutate: vi.fn(), reset: vi.fn(), data: undefined as unknown, error: null as Error | null, isPending: false }));
const offersQuery = vi.hoisted(() => ({ data: undefined as unknown, isLoading: false, error: null, refetch: vi.fn() }));
vi.mock('@/hooks/use-apple-subscription-offers', () => ({
  usePlanAppleOffer: () => plan,
  useApplyAppleOfferPlan: () => apply,
  useAppleSubscriptionOffers: () => offersQuery,
}));
vi.mock('@/lib/web/client', () => ({ apiFetch: vi.fn() }));

const { AppleOfferLifecycleDialog } = await import('../apple-offer-lifecycle-dialog');
const { OfferItem } = await import('../apple-subscription-offers');
const { AppleOfferRuleDialog } = await import('../apple-offer-rule-dialog');
const { lifecycleActions, offerLifecycleKey, localToday } = await import('../apple-offer-lifecycle');
const { ReviewDialog } = await import('@/components/pricing/review-dialog');
const { Button } = await import('@/components/ui/button');

const US = { currency: 'USD', amount: '29.99', pricePointId: 'us-2999' };
const product = { platform: 'apple' as const, type: 'subscription' as const, id: '123' };
const offerCode = (active: boolean): StoreOffer => ({
  kind: 'apple.offerCode',
  storeId: 'oc-1',
  key: 'EXAMPLE-NEWSLETTER-50',
  name: 'Newsletter 50',
  mode: 'PAY_UP_FRONT',
  duration: 'P1Y',
  eligibility: { type: 'apple.offerCode', customerEligibilities: ['NEW'], offerEligibility: 'STACK_WITH_INTRO_OFFERS' },
  status: { active },
  prices: { US },
});
const intro = (end?: string): StoreOffer => ({
  kind: 'apple.intro',
  storeId: 'intro-group',
  key: `intro:PAY_UP_FRONT:P1M:1:2030-01-01:${end ?? ''}`,
  mode: 'PAY_UP_FRONT',
  duration: 'P1M',
  periods: 1,
  eligibility: { type: 'apple.intro' },
  schedule: { start: '2030-01-01', ...(end ? { end } : {}) },
  storeRefs: { US: 'intro-us' },
  prices: { US },
});
const winBack = (end?: string): StoreOffer => ({
  kind: 'apple.winBack',
  storeId: 'wb-1',
  key: 'example_winback',
  mode: 'PAY_UP_FRONT',
  duration: 'P1Y',
  schedule: { start: '2030-01-01', ...(end ? { end } : {}) },
  prices: { US },
});
const promo: StoreOffer = { kind: 'apple.promo', storeId: 'p-1', key: 'example_half', mode: 'PAY_UP_FRONT', duration: 'P1Y', prices: { US } };

const buttons = (tree: unknown) => findAll(tree, (el) => el.type === 'button').map((el) => textOf(el).trim());

beforeEach(() => {
  plan.mutate.mockReset();
  plan.reset.mockReset();
  plan.data = undefined;
  plan.error = null;
  apply.mutate.mockReset();
  apply.reset.mockReset();
  apply.data = undefined;
  apply.error = null;
});

describe('lifecycle actions on an offer card', () => {
  it('offers the action that applies to the current state, never for promos or offers with read problems', () => {
    expect(lifecycleActions(offerCode(true))).toEqual(['deactivate']);
    expect(lifecycleActions(offerCode(false))).toEqual(['activate']);
    expect(lifecycleActions(intro())).toEqual(['deactivate']);
    expect(lifecycleActions(intro('2030-02-01'))).toEqual(['deactivate', 'activate']);
    expect(lifecycleActions(winBack('2030-02-01'))).toEqual(['deactivate', 'activate']);
    expect(lifecycleActions(promo)).toEqual([]);
    expect(lifecycleActions({ ...offerCode(true), problems: ['a price without a territory'] })).toEqual([]);
    expect(lifecycleActions({ ...intro(), territoryProblems: { DE: 'no price point' } })).toEqual([]);
    expect(lifecycleActions({ ...winBack(), mode: null })).toEqual([]);
  });

  it('finds an intro offer by its terms and start date, without the end date the list groups by', () => {
    expect(offerLifecycleKey(intro('2030-02-01'))).toBe(introOfferKey({ mode: 'PAY_UP_FRONT', duration: 'P1M', start: '2030-01-01' }));
    expect(offerLifecycleKey(offerCode(true))).toBe('EXAMPLE-NEWSLETTER-50');
    expect(offerLifecycleKey(winBack())).toBe('example_winback');
  });

  it('shows Deactivate / Activate buttons on the card and opens the dialog for the one clicked', () => {
    const card = new Harness(OfferItem, { subscriptionId: '123', offer: intro('2030-02-01') }).render();
    expect(buttons(card.tree)).toEqual(expect.arrayContaining(['Deactivate', 'Activate']));
    card.act(() => (find(card.tree, (el) => el.type === 'button' && textOf(el).trim() === 'Activate').props.onClick as () => void)());
    const dialog = find(card.tree, (el) => el.type === AppleOfferLifecycleDialog, 'lifecycle dialog');
    expect(dialog.props).toMatchObject({ subscriptionId: '123', kind: 'apple.intro', action: 'activate', open: true });

    // View-only: an offer with read problems, and a promo (which keeps its re-price button)
    const broken = new Harness(OfferItem, { subscriptionId: '123', offer: { ...offerCode(true), problems: ['unreadable'] } }).render();
    expect(buttons(broken.tree)).not.toContain('Deactivate');
    const promoCard = new Harness(OfferItem, { subscriptionId: '123', offer: promo }).render();
    expect(buttons(promoCard.tree)).toContain('Update prices to rule');
    expect(buttons(promoCard.tree).filter((b) => b === 'Deactivate' || b === 'Activate')).toEqual([]);
    expect(findAll(promoCard.tree, (el) => el.type === AppleOfferRuleDialog)).toHaveLength(0);
  });
});

describe('AppleOfferLifecycleDialog', () => {
  const open = (offer: StoreOffer, kind: 'apple.offerCode' | 'apple.intro' | 'apple.winBack', action: 'deactivate' | 'activate') =>
    new Harness(AppleOfferLifecycleDialog, { subscriptionId: '123', offer, kind, action, open: true, onOpenChange: vi.fn() }).render();
  const preview = (tree: unknown) => find(tree, (el) => el.type === Button && textOf(el).trim() === 'Preview', 'Preview button');
  const reviewAndApply = (tree: unknown) => find(tree, (el) => el.type === Button && textOf(el).startsWith('Review and apply'), 'Review button');
  const endDateInput = (tree: unknown) => find(tree, (el) => el.props.id === 'offer-end-date', 'end date input');

  it('ends an intro offer on today by default, reviews end date before -> after and applies with the hash', () => {
    const harness = open(intro(), 'apple.intro', 'deactivate');
    expect(endDateInput(harness.tree).props.value).toBe(localToday());
    expect(textOf(harness.tree)).toMatch(/Defaults to today/);
    expect(reviewAndApply(harness.tree).props.disabled).toBe(true);

    harness.act(() => (endDateInput(harness.tree).props.onChange as (e: unknown) => void)({ target: { value: '2030-02-01' } }));
    harness.act(() => (preview(harness.tree).props.onClick as () => void)());
    const key = introOfferKey({ mode: 'PAY_UP_FRONT', duration: 'P1M', start: '2030-01-01' });
    expect(plan.mutate).toHaveBeenCalledWith({ action: 'deactivate', kind: 'apple.intro', offer: key, endDate: '2030-02-01' });

    plan.data = planOfferLifecycle({ app: { bundleId: 'com.example.test' }, product, existing: [intro()], kind: 'apple.intro', key, action: 'deactivate', endDate: '2030-02-01' });
    harness.render();
    expect(reviewAndApply(harness.tree).props.disabled).toBe(false);
    harness.act(() => (reviewAndApply(harness.tree).props.onClick as () => void)());
    const review = find(harness.tree, (el) => el.type === ReviewDialog, 'review dialog');
    expect(review.props.open).toBe(true);
    expect(review.props.changes).toEqual([expect.objectContaining({ label: 'End date', before: 'none', after: '2030-02-01' })]);

    (review.props.onApply as () => void)();
    const { changeSet, hash } = plan.data as { changeSet: unknown; hash: string };
    expect(apply.mutate).toHaveBeenCalledWith({ changeSet, confirm: hash }, expect.anything());
  });

  it('refuses to preview without a valid end date', () => {
    const harness = open(winBack(), 'apple.winBack', 'deactivate');
    harness.act(() => (endDateInput(harness.tree).props.onChange as (e: unknown) => void)({ target: { value: '' } }));
    expect(preview(harness.tree).props.disabled).toBe(true);
  });

  it('deactivates an offer code with no end date, reviewing Active -> Inactive', () => {
    const harness = open(offerCode(true), 'apple.offerCode', 'deactivate');
    expect(findAll(harness.tree, (el) => el.props.id === 'offer-end-date')).toHaveLength(0);
    harness.act(() => (preview(harness.tree).props.onClick as () => void)());
    expect(plan.mutate).toHaveBeenCalledWith({ action: 'deactivate', kind: 'apple.offerCode', offer: 'EXAMPLE-NEWSLETTER-50' });
    plan.data = planOfferLifecycle({ app: { bundleId: 'com.example.test' }, product, existing: [offerCode(true)], kind: 'apple.offerCode', key: 'EXAMPLE-NEWSLETTER-50', action: 'deactivate' });
    harness.render();
    const review = find(harness.tree, (el) => el.type === ReviewDialog, 'review dialog');
    expect(review.props.changes).toEqual([expect.objectContaining({ before: 'Active', after: 'Inactive' })]);
  });

  it('re-activates a win-back offer by removing its end date', () => {
    const harness = open(winBack('2030-02-01'), 'apple.winBack', 'activate');
    expect(findAll(harness.tree, (el) => el.props.id === 'offer-end-date')).toHaveLength(0);
    harness.act(() => (preview(harness.tree).props.onClick as () => void)());
    expect(plan.mutate).toHaveBeenCalledWith({ action: 'activate', kind: 'apple.winBack', offer: 'example_winback' });
  });

  it('shows a planner refusal and offers nothing to apply', () => {
    plan.error = new Error('The offer code "EXAMPLE-NEWSLETTER-50" is already inactive');
    const harness = open(offerCode(false), 'apple.offerCode', 'activate');
    expect(textOf(harness.tree)).toContain('already inactive');
    expect(reviewAndApply(harness.tree).props.disabled).toBe(true);
  });
});
