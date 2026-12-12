import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { InAppProduct } from '@/lib/google-play/types';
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

// Google Play bills AR in USD now; the stored product price is still ARS
const regionCurrencies = vi.hoisted(() => vi.fn());
vi.mock('@/hooks/use-region-currencies', () => ({ useRegionCurrencies: regionCurrencies }));

vi.mock('@/hooks/use-apple-app-price', () => ({ useAppleAppPrice: () => ({ data: undefined }) }));
vi.mock('@/hooks/use-products', () => ({ useUpdateProductPrices: () => ({ mutateAsync: vi.fn() }) }));

const { BulkPricingModal } = await import('../bulk-pricing-modal');
const { ReviewDialog } = await import('@/components/pricing/review-dialog');
const { Checkbox } = await import('@/components/ui/checkbox');
const { TableCell, TableRow } = await import('@/components/ui/table');
const { Button } = await import('@/components/ui/button');
const { Select } = await import('@/components/ui/select');

const product = {
  packageName: 'com.example.app',
  sku: 'coins_100',
  status: 'active',
  purchaseType: 'managedUser',
  defaultPrice: { currencyCode: 'USD', units: '4', nanos: 990000000 },
  prices: {
    US: { currencyCode: 'USD', units: '4', nanos: 990000000 },
    AR: { currencyCode: 'ARS', units: '9999' },
  },
  listings: {},
  defaultLanguage: 'en-US',
} satisfies InAppProduct;

type Props = Parameters<typeof BulkPricingModal>[0];

async function openModal() {
  const harness = new Harness<Props>(BulkPricingModal, { product, open: true, onOpenChange: vi.fn() });
  harness.render();
  return harness.settle();
}

const row = (tree: unknown, region: string): ElementLike => find(tree, (el) => el.type === TableRow && el.key === region, `${region} row`);
const applyButton = (tree: unknown) => find(tree, (el) => el.type === Button && textOf(el).startsWith('Apply to'), 'Apply button');
const review = (tree: unknown) => find(tree, (el) => el.type === ReviewDialog, 'review dialog');

describe('BulkPricingModal (Google Play): a region Play moved to a new currency', () => {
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
    expect(regionCurrencies).toHaveBeenCalledWith(true);
    const ar = row(tree, 'AR');
    // checkbox, region, country, currency, multiplier, current, new, change
    const cells = findAll(ar.props.children, (el) => el.type === TableCell);
    expect(cells).toHaveLength(8);
    expect(textOf(cells[3])).toBe('USD');
    expect(textOf(cells[5])).toMatch(/^ARS\s9,999\.00$/); // Intl puts a no-break space here
    expect(textOf(cells[6])).toMatch(/^\$\d+\.\d\d/);
    expect(textOf(cells[7])).toBe('ARS → USD');
    expect(findAll(ar, (el) => (el.props as { to?: string }).to === 'USD')).toHaveLength(1);
  });

  it('opens the review with AR selected, priced in USD', async () => {
    const harness = await openModal();
    harness.act(() => (applyButton(harness.tree).props.onClick as () => void)());
    expect(toast.error).not.toHaveBeenCalled();
    const dialog = review(harness.tree);
    expect(dialog.props.open).toBe(true);
    const ar = (dialog.props.changes as Array<{ id: string; after: string; beforeAmount: number | null; note?: string }>).find((c) => c.id === 'AR')!;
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
});

describe('BulkPricingModal (Google Play): base price follows the base region currency', () => {
  beforeEach(() => {
    apiFetch.mockReset();
    apiFetch.mockResolvedValue({ ok: false, json: async () => ({ success: false }) });
    regionCurrencies.mockReset();
    regionCurrencies.mockReturnValue({ data: { currencies: { AR: 'USD' } } });
  });

  const jpProduct = {
    ...product,
    prices: { ...product.prices, JP: { currencyCode: 'JPY', units: '1200' } },
  } satisfies InAppProduct;

  async function openWith(p: InAppProduct) {
    const harness = new Harness<Props>(BulkPricingModal, { product: p, open: true, onOpenChange: vi.fn() });
    harness.render();
    return harness.settle();
  }

  const baseRegionSelect = (tree: unknown) =>
    find(tree, (el) => el.type === Select && findAll(el.props.children, (c) => (c.props as { id?: string }).id === 'base-region').length > 0, 'base region select');
  const basePriceInput = (tree: unknown) => find(tree, (el) => (el.props as { id?: string }).id === 'base-price', 'base price input');
  const basePriceLabel = (tree: unknown) => find(tree, (el) => (el.props as { htmlFor?: string }).htmlFor === 'base-price', 'base price label');

  async function chooseBase(p: InAppProduct, region: string) {
    const harness = await openWith(p);
    harness.act(() => (baseRegionSelect(harness.tree).props.onValueChange as (v: string) => void)(region));
    await harness.settle();
    return harness;
  }

  it('prefills the US price in USD by default', async () => {
    const { tree } = await openWith(jpProduct);
    expect(basePriceInput(tree).props.value).toBe('4.99');
    expect(textOf(basePriceLabel(tree))).toBe('Base Price (USD — US)');
  });

  it('JP: the base currency is JPY and the JPY price is prefilled as JPY', async () => {
    const harness = await chooseBase(jpProduct, 'JP');
    expect(textOf(basePriceLabel(harness.tree))).toBe('Base Price (JPY — JP)');
    expect(basePriceInput(harness.tree).props.value).toBe('1200');
  });

  it('AR: Play bills USD now, so the stored ARS price is not prefilled', async () => {
    const harness = await chooseBase(product, 'AR');
    expect(textOf(basePriceLabel(harness.tree))).toBe('Base Price (USD — AR)');
    expect(basePriceInput(harness.tree).props.value).toBe('');
  });

  it('without live currencies: the region table currency (JP: JPY; AR: USD, so no ARS prefill)', async () => {
    regionCurrencies.mockReturnValue({ data: undefined });
    const jp = await chooseBase(jpProduct, 'JP');
    expect(textOf(basePriceLabel(jp.tree))).toBe('Base Price (JPY — JP)');
    expect(basePriceInput(jp.tree).props.value).toBe('1200');
    const ar = await chooseBase(product, 'AR');
    expect(textOf(basePriceLabel(ar.tree))).toBe('Base Price (USD — AR)');
    expect(basePriceInput(ar.tree).props.value).toBe('');
  });
});
