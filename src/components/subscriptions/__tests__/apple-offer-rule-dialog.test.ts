// The App Store promotional offer dialog with the shared offer pricing picker
// (PRI-257): what each pricing sends to the plan route, and how a strategy
// plan's rows reach the preview and the review.
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { StoreOffer } from '@/lib/pricing';
import { Harness, find, textOf } from '@/components/__tests__/fixtures/hook-harness';

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>();
  const { hooks } = await import('@/components/__tests__/fixtures/hook-harness');
  return { ...actual, ...hooks, default: { ...actual, ...hooks } };
});

const plan = vi.hoisted(() => ({ mutate: vi.fn(), reset: vi.fn(), data: undefined as unknown, error: null as Error | null, isPending: false }));
const apply = vi.hoisted(() => ({ mutate: vi.fn(), reset: vi.fn(), data: undefined as unknown, error: null as Error | null, isPending: false }));
vi.mock('@/hooks/use-apple-subscription-offers', () => ({
  usePlanAppleOffer: () => plan,
  useApplyAppleOfferPlan: () => apply,
}));
vi.mock('@/lib/web/client', () => ({ apiFetch: vi.fn() }));

const { AppleOfferRuleDialog } = await import('../apple-offer-rule-dialog');
const { ApplePricingPicker } = await import('@/components/pricing/offer-pricing-picker');
const { ReviewDialog } = await import('@/components/pricing/review-dialog');
const { Button } = await import('@/components/ui/button');

beforeEach(() => {
  plan.mutate.mockReset();
  plan.reset.mockReset();
  apply.mutate.mockReset();
  apply.reset.mockReset();
  plan.data = undefined;
  apply.data = undefined;
});

const promo: StoreOffer = { kind: 'apple.promo', storeId: 'p1', key: 'example_half', name: 'Half', mode: 'PAY_AS_YOU_GO', duration: 'P3M', periods: 3, prices: {} };
const preview = (tree: unknown) => find(tree, (el) => el.type === Button && textOf(el).trim() === 'Preview', 'Preview button');
const picker = (tree: unknown) => find(tree, (el) => el.type === ApplePricingPicker, 'pricing picker');
const input = (tree: unknown, id: string) => find(tree, (el) => (el.props as { id?: string }).id === id, id);

describe('AppleOfferRuleDialog pricing', () => {
  it('re-prices with percent of current as before (basis from the offer mode)', () => {
    const harness = new Harness(AppleOfferRuleDialog, { subscriptionId: '123', target: { kind: 'update', offer: promo }, open: true, onOpenChange: vi.fn() }).render();
    harness.act(() => (preview(harness.tree).props.onClick as () => void)());
    expect(plan.mutate).toHaveBeenCalledWith({ action: 'updatePrices', offer: 'p1', pricing: { type: 'percentOfCurrent', percent: '50', basis: 'perPeriod', snap: 'nearest' } });
  });

  it('creates from an index strategy with a custom table, and refuses to preview an incomplete one', () => {
    const harness = new Harness(AppleOfferRuleDialog, { subscriptionId: '123', target: { kind: 'create' }, open: true, onOpenChange: vi.fn() }).render();
    harness.act(() => (input(harness.tree, 'offer-name').props.onChange as (e: unknown) => void)({ target: { value: 'Half' } }));
    harness.act(() => (input(harness.tree, 'offer-code').props.onChange as (e: unknown) => void)({ target: { value: 'example_half' } }));
    const form = picker(harness.tree).props.form as { strategy: object };
    expect(picker(harness.tree).props.payUpFront).toBe(true);
    harness.act(() => (picker(harness.tree).props.onChange as (f: unknown) => void)({ ...form, type: 'strategy', strategy: { ...form.strategy, strategy: 'custom', baseAmount: '29.99' } }));
    expect(preview(harness.tree).props.disabled).toBe(true);
    expect(textOf(harness.tree)).toMatch(/Custom multipliers: type or paste the table/);
    const next = picker(harness.tree).props.form as { strategy: object };
    harness.act(() => (picker(harness.tree).props.onChange as (f: unknown) => void)({ ...next, snap: 'floor', strategy: { ...next.strategy, multipliers: 'GB=0.9\nIN=0.4' } }));
    harness.act(() => (preview(harness.tree).props.onClick as () => void)());
    expect(plan.mutate).toHaveBeenCalledWith({
      action: 'create',
      name: 'Half',
      offerCode: 'example_half',
      mode: 'PAY_UP_FRONT',
      duration: 'P1Y',
      pricing: { type: 'strategy', strategy: 'custom', base: { territory: 'US', amount: '29.99' }, rounding: 'none', multipliers: { GB: '0.9', IN: '0.4' }, snap: 'floor' },
    });
  });

  it("shows a strategy plan's rows with multiplier, source and PPP fills, and passes them to the review", () => {
    const strategy = {
      strategy: 'custom',
      base: { territory: 'US', amount: '29.99' },
      filled: { IN: '0.31' },
      pppPastLimit: [],
      needsStoreRates: [],
      referenceData: ['ppp'],
      territories: { IN: { multiplier: '0.31', source: 'ppp-fill', exchangeRateSource: 'fallback' } },
      derivation: { rows: [{ territory: 'IN', currency: 'INR', currentPrice: null, fullPriceEquivalent: null, exactTarget: '777.3', snappedPrice: '799', pricePointId: 'in-799', deviation: null, deviationRatio: null, flags: [], ok: true }], summary: {} },
    };
    plan.data = {
      changeSet: { id: 'offer-plan-1', ops: [{ id: 'op-0001' }] },
      hash: 'c'.repeat(32),
      entry: { key: 'example_half', action: 'updatePrices', refusals: [], warnings: ['Priced by the custom strategy from US 29.99'], changes: [{ territory: 'IN', before: null, after: { currency: 'INR', amount: '799', pricePointId: 'in-799' } }], strategy },
    };
    const harness = new Harness(AppleOfferRuleDialog, { subscriptionId: '123', target: { kind: 'update', offer: promo }, open: true, onOpenChange: vi.fn() }).render();
    const table = find(harness.tree, (el) => Array.isArray((el.props as { rows?: unknown }).rows) && 'changed' in (el.props as object), 'preview table');
    expect(table.props).toMatchObject({ rows: [{ territory: 'IN', exactTarget: '777.3' }], strategy: { strategy: 'custom' } });
    expect(picker(harness.tree).props.preview).toBe(strategy);
    const review = find(harness.tree, (el) => el.type === ReviewDialog, 'review dialog');
    expect(review.props.changes).toEqual([expect.objectContaining({ id: 'IN', note: 'PPP fill', detail: 'computed 777.3 INR · ×0.31 (PPP fill) · rate from built-in fallback rates' })]);
  });
});
