import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { BasePlan, Subscription } from '@/lib/google-play/types';
import { Harness, find, findAll, textOf, type ElementLike } from '@/components/__tests__/fixtures/hook-harness';

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>();
  const { hooks } = await import('@/components/__tests__/fixtures/hook-harness');
  return { ...actual, ...hooks, default: { ...actual, ...hooks } };
});

const toast = vi.hoisted(() => ({ error: vi.fn(), warning: vi.fn(), info: vi.fn(), success: vi.fn() }));
vi.mock('sonner', () => ({ toast }));

// The PPP and exchange-rate fetches fail: the modal falls back to its built-in data
const apiFetch = vi.hoisted(() => vi.fn());
vi.mock('@/lib/web/client', () => ({ apiFetch }));

// The review's "Store price" column (PRI-267): its own read, switched off by default
const storePriceColumn = vi.hoisted(() =>
  vi.fn((..._args: unknown[]): { table: unknown; column: { on: boolean; onToggle: (on: boolean) => void; store: string; message?: string } } => ({
    table: null,
    column: { on: false, onToggle: () => {}, store: 'Google Play' },
  }))
);
vi.mock('@/hooks/use-store-prices', () => ({ useStorePriceColumn: storePriceColumn }));
vi.mock('@/store/auth-store', () => ({
  useAuthStore: (select: (state: Record<string, unknown>) => unknown) => select({ bundleId: 'com.example.app', packageName: 'com.example.app' }),
}));

// Google Play bills AR in USD now; the stored base plan price is still ARS
const regionCurrencies = vi.hoisted(() => vi.fn());
vi.mock('@/hooks/use-region-currencies', () => ({ useRegionCurrencies: regionCurrencies }));

vi.mock('@/hooks/use-subscriptions', () => ({ useUpdateBasePlanPrices: () => ({ mutateAsync: vi.fn() }) }));

const { SubscriptionBulkPricingModal } = await import('../bulk-pricing-modal');
const { ReviewDialog } = await import('@/components/pricing/review-dialog');
const { Checkbox } = await import('@/components/ui/checkbox');
const { Select } = await import('@/components/ui/select');
const { TableCell, TableRow } = await import('@/components/ui/table');
const { Button } = await import('@/components/ui/button');

const basePlan: BasePlan = {
  basePlanId: 'monthly',
  state: 'active',
  regionalConfigs: [
    { regionCode: 'US', price: { currencyCode: 'USD', units: '9', nanos: 990000000 } },
    { regionCode: 'AR', price: { currencyCode: 'ARS', units: '9999' } },
    { regionCode: 'JP', price: { currencyCode: 'JPY', units: '1200' } },
  ],
};
const subscription = { packageName: 'com.example.app', productId: 'premium', basePlans: [basePlan], listings: [] } as Subscription;

type Props = Parameters<typeof SubscriptionBulkPricingModal>[0];

async function openModal() {
  const harness = new Harness<Props>(SubscriptionBulkPricingModal, { subscription, basePlan, open: true, onOpenChange: vi.fn() });
  harness.render();
  return harness.settle();
}

const row = (tree: unknown, region: string): ElementLike => find(tree, (el) => el.type === TableRow && el.key === region, `${region} row`);
const applyButton = (tree: unknown) => find(tree, (el) => el.type === Button && textOf(el).startsWith('Apply to'), 'Apply button');
const review = (tree: unknown) => find(tree, (el) => el.type === ReviewDialog, 'review dialog');
const baseRegionSelect = (tree: unknown) => find(tree, (el) => el.type === Select && findAll(el.props.children, (c) => c.props.id === 'base-region').length === 1, 'base region select');
const basePriceInput = (tree: unknown) => find(tree, (el) => el.props.id === 'base-price', 'base price input');

describe('SubscriptionBulkPricingModal: a region Play moved to a new currency', () => {
  beforeEach(() => {
    toast.error.mockReset();
    toast.warning.mockReset();
    apiFetch.mockReset();
    apiFetch.mockResolvedValue({ ok: false, json: async () => ({ success: false }) });
    regionCurrencies.mockReset();
    regionCurrencies.mockReturnValue({ data: { currencies: { AR: 'USD' } } });
  });

  it('previews AR in USD, with the ARS → USD change cell', async () => {
    const { tree } = await openModal();
    const ar = row(tree, 'AR');
    // checkbox, region, country, currency, multiplier, current, new, change
    const cells = findAll(ar.props.children, (el) => el.type === TableCell);
    expect(cells).toHaveLength(8);
    expect(textOf(cells[3])).toBe('USD');
    expect(textOf(cells[5])).toMatch(/^ARS\s9,999\.00$/); // Intl puts a no-break space here
    expect(textOf(cells[6])).toMatch(/^\$\d+\.\d\d/);
    expect(textOf(cells[7])).toBe('ARS → USD');
    // and flagged with the currency badge
    expect(findAll(ar, (el) => (el.props as { to?: string }).to === 'USD')).toHaveLength(1);
  });

  it('opens the review with AR selected, priced in USD', async () => {
    const harness = await openModal();
    harness.act(() => (applyButton(harness.tree).props.onClick as () => void)());
    expect(toast.error).not.toHaveBeenCalled();
    const dialog = review(harness.tree);
    expect(dialog.props.open).toBe(true);
    const ar = (dialog.props.changes as Array<{ id: string; before: string; after: string; beforeAmount: number | null; note?: string }>).find((c) => c.id === 'AR')!;
    expect(ar.after).toContain('$');
    expect(ar.beforeAmount).toBeNull(); // no percentage across currencies
    expect(ar.note).toBe('Currency change: billing now in USD');
  });

  it('refuses to open the review while AR is deselected', async () => {
    const harness = await openModal();
    harness.act(() => (find(row(harness.tree, 'AR'), (el) => el.type === Checkbox, 'AR checkbox').props.onCheckedChange as () => void)());
    expect(find(row(harness.tree, 'AR'), (el) => el.type === Checkbox).props.checked).toBe(false);

    harness.act(() => (applyButton(harness.tree).props.onClick as () => void)());
    expect(toast.error).toHaveBeenCalledTimes(1);
    expect(toast.error.mock.calls[0][0]).toBe('Select AR: Google Play refuses this update until it has a price in the new currency');
    expect(toast.error.mock.calls[0][1]).toEqual({ description: 'AR: billing now in USD (was ARS 9999)' });
    expect(review(harness.tree).props.open).toBe(false);
  });

  it('does not prefill the base price from the old-currency AR price', async () => {
    const harness = await openModal();
    expect(basePriceInput(harness.tree).props.value).toBe('9.99');

    harness.act(() => (baseRegionSelect(harness.tree).props.onValueChange as (v: string) => void)('AR'));
    expect(basePriceInput(harness.tree).props.value).toBe('9.99');
    expect(textOf(find(harness.tree, (el) => el.props.htmlFor === 'base-price', 'base price label'))).toContain('USD — AR');

    // A region still billed in its stored currency does prefill
    harness.act(() => (baseRegionSelect(harness.tree).props.onValueChange as (v: string) => void)('JP'));
    expect(basePriceInput(harness.tree).props.value).toBe('1200');
  });
});

const { LocalTaxOption } = await import('@/components/pricing/local-tax-option');

describe('SubscriptionBulkPricingModal: include local tax (PRI-265)', () => {
  const option = (tree: unknown) => find(tree, (el) => el.type === LocalTaxOption, 'local tax option');
  type Change = { id: string; after: string; detail?: string };
  const jpAfter = (harness: Awaited<ReturnType<typeof openModal>>) => {
    harness.act(() => (applyButton(harness.tree).props.onClick as () => void)());
    const dialog = review(harness.tree);
    const change = (dialog.props.changes as Change[]).find((c) => c.id === 'JP')!;
    harness.act(() => (dialog.props.onOpenChange as (open: boolean) => void)(false));
    return change;
  };

  beforeEach(() => {
    toast.error.mockReset();
    apiFetch.mockReset();
    apiFetch.mockResolvedValue({ ok: false, json: async () => ({ success: false }) });
    regionCurrencies.mockReset();
    regionCurrencies.mockReturnValue({ data: { currencies: { AR: 'USD' }, taxFactors: { US: 1, JP: 1.1 } } });
  });

  it("is off by default; ticked, JP is priced with Play's tax factor and the review row says so", async () => {
    const harness = await openModal();
    expect(option(harness.tree).props.checked).toBe(false);
    const plain = jpAfter(harness);
    expect(plain.detail).toBeUndefined();

    harness.act(() => (option(harness.tree).props.onCheckedChange as (v: boolean) => void)(true));
    expect(option(harness.tree).props.checked).toBe(true);
    const taxed = jpAfter(harness);
    expect(taxed.after).not.toBe(plain.after);
    expect(taxed.detail).toMatch(/^Local tax ×1\.1000 \(Google Play's tax figures\); .+ without it$/);
  });

  it('a base region without a figure: one warning, prices unchanged', async () => {
    regionCurrencies.mockReturnValue({ data: { currencies: { AR: 'USD' }, taxFactors: { JP: 1.1 } } });
    const harness = await openModal();
    const plain = jpAfter(harness);
    harness.act(() => (option(harness.tree).props.onCheckedChange as (v: boolean) => void)(true));
    expect((option(harness.tree).props.state as { baseWarning?: string }).baseWarning).toMatch(/^US: base territory, no tax figure/);
    expect(jpAfter(harness).after).toBe(plain.after);
  });
});

describe('SubscriptionBulkPricingModal: the review\'s "Store price" column (PRI-267)', () => {
  beforeEach(() => {
    apiFetch.mockReset();
    apiFetch.mockResolvedValue({ ok: false, json: async () => ({ success: false }) });
    regionCurrencies.mockReset();
    regionCurrencies.mockReturnValue({ data: { currencies: { AR: 'USD' } } });
    storePriceColumn.mockReset();
  });

  it("asks for Play's conversion of the base region's current base-plan price, following the base region; JP's figure shows on its row", async () => {
    const table = {
      store: 'google-play',
      anchor: { territory: 'US', currency: 'USD', price: '9.99' },
      readAt: '2026-12-31T00:00:00.000Z',
      prices: { JP: { currency: 'JPY', price: '1500' } },
    };
    const column = { on: true, onToggle: vi.fn(), store: 'Google Play' };
    storePriceColumn.mockReturnValue({ table, column });
    const harness = await openModal();
    expect(storePriceColumn).toHaveBeenLastCalledWith('/api/region-currencies?price=USD%209.99&region=US', 'com.example.app', 'Google Play', 'US has no current price to convert');
    harness.act(() => (baseRegionSelect(harness.tree).props.onValueChange as (v: string) => void)('JP'));
    expect(storePriceColumn).toHaveBeenLastCalledWith('/api/region-currencies?price=JPY%201200&region=JP', 'com.example.app', 'Google Play', 'JP has no current price to convert');
    harness.act(() => (baseRegionSelect(harness.tree).props.onValueChange as (v: string) => void)('US'));
    harness.act(() => (applyButton(harness.tree).props.onClick as () => void)());
    const dialog = review(harness.tree);
    expect(dialog.props.storePrice).toBe(column);
    const jp = (dialog.props.changes as Array<{ id: string; store?: { text: string; difference: string | null } }>).find((c) => c.id === 'JP')!;
    expect(jp.store?.text).toBe('JPY 1500');
    expect(jp.store?.difference).not.toBeNull();
  });
});
