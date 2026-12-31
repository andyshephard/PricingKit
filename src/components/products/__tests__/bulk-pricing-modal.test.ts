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

// Google Play bills AR in USD now; the stored product price is still ARS
const regionCurrencies = vi.hoisted(() => vi.fn());
vi.mock('@/hooks/use-region-currencies', () => ({ useRegionCurrencies: regionCurrencies }));

// App Store: Apple's own conversion (equalizations), read only when a currency lacks a live rate
const appleStoreRates = vi.hoisted(() => vi.fn((..._args: unknown[]): { data: unknown } => ({ data: undefined })));
vi.mock('@/hooks/use-apple-store-rates', () => ({ useAppleInAppPurchaseStoreRates: appleStoreRates }));

const appleAppPrice = vi.hoisted(() => vi.fn((_enabled?: boolean) => ({ data: undefined })));
vi.mock('@/hooks/use-apple-app-price', () => ({ useAppleAppPrice: appleAppPrice }));
vi.mock('@/hooks/use-products', () => ({ useUpdateProductPrices: () => ({ mutateAsync: vi.fn() }) }));

const { BulkPricingModal } = await import('../bulk-pricing-modal');
const { ReviewDialog } = await import('@/components/pricing/review-dialog');
const { Checkbox } = await import('@/components/ui/checkbox');
const { TableCell, TableRow } = await import('@/components/ui/table');
const { Button } = await import('@/components/ui/button');
const { Select } = await import('@/components/ui/select');
const { RegionPriceWarnings } = await import('@/components/pricing/region-price-warnings');
const { getSupportedAppleTerritories } = await import('@/lib/apple-connect/territories');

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

describe('BulkPricingModal (App Store in-app purchase): no live rate -> the App Store conversion (PRI-213)', () => {
  const appleProduct = {
    ...product,
    prices: {
      USA: { customerPrice: '4.99', currency: 'USD' },
      GBR: { customerPrice: '4.99', currency: 'GBP' },
    },
    _appleProduct: { baseTerritory: 'USA' },
  } as unknown as InAppProduct;

  function liveRates(rates: Record<string, number>) {
    apiFetch.mockImplementation(async (url: string) =>
      url === '/api/exchange-rates'
        ? { ok: true, json: async () => ({ success: true, data: { base: 'USD', rates, fetchedAt: '2026-12-14T00:00:00Z' } }) }
        : { ok: false, json: async () => ({ success: false }) }
    );
  }

  async function openApple() {
    const harness = new Harness<Props>(BulkPricingModal, { product: appleProduct, open: true, onOpenChange: vi.fn() });
    harness.render();
    return harness.settle();
  }

  beforeEach(() => {
    apiFetch.mockReset();
    regionCurrencies.mockReset();
    regionCurrencies.mockReturnValue({ data: undefined });
    appleStoreRates.mockReset();
    appleStoreRates.mockReturnValue({ data: { store: 'app-store', regions: { US: { currency: 'USD', unitsPerUsd: 1 }, GB: { currency: 'GBP', unitsPerUsd: 0.5 } } } });
  });

  it("prices GBP, missing from the live rates, at the App Store's equalizations and says so on the row", async () => {
    liveRates({ EUR: 0.9 });
    const { tree } = await openApple();
    expect(appleStoreRates).toHaveBeenLastCalledWith('coins_100', true);
    expect(regionCurrencies).toHaveBeenCalledWith(false);
    const warnings = find(row(tree, 'GBR'), (el) => el.type === RegionPriceWarnings, 'GBR warnings').props.warnings as string[];
    expect(warnings).toContain("GBR: no exchange rate for GBP in the live exchange rates; used the App Store's price equalizations (1 USD = 0.5 GBP)");
  });

  it('every currency has a live rate: the equalizations are never asked for', async () => {
    const rates = Object.fromEntries(getSupportedAppleTerritories().map((t) => [t.currency, 1.5]));
    liveRates(rates);
    await openApple();
    expect(appleStoreRates).toHaveBeenLastCalledWith('coins_100', false);
    expect(appleStoreRates.mock.calls.every((c) => c[1] === false)).toBe(true);
  });

  it("Store price column (PRI-267): asks for Apple's equalizations of the schedule base territory's point, and looks rows (alpha-3) up by alpha-2", async () => {
    const rates = Object.fromEntries(getSupportedAppleTerritories().map((t) => [t.currency, 1.5]));
    liveRates(rates);
    storePriceColumn.mockReset();
    const table = {
      store: 'app-store',
      anchor: { territory: 'US', currency: 'USD', price: '4.99' },
      readAt: '2026-12-31T00:00:00.000Z',
      prices: { GB: { currency: 'GBP', price: '3.99', pricePointId: 'p-gbr' } },
    };
    storePriceColumn.mockReturnValue({ table, column: { on: true, onToggle: vi.fn(), store: 'App Store' } });
    const harness = await openApple();
    expect(storePriceColumn).toHaveBeenCalledWith('/api/apple/products/coins_100/store-rates?anchor=base&territory=US', 'com.example.app', 'App Store', expect.any(String), { territory: 'US', currency: 'USD', price: '4.99' });
    harness.act(() => (applyButton(harness.tree).props.onClick as () => void)());
    const changes = review(harness.tree).props.changes as Array<{ id: string; store?: { text: string } }>;
    const gbr = changes.find((c) => c.id === 'GBR');
    expect(gbr?.store?.text).toBe('GBP 3.99');
  });

  it('Store price column (PRI-283): another base region picked in the modal -> the path names it, so the server converts the territory the cache key and anchor follow', async () => {
    const rates = Object.fromEntries(getSupportedAppleTerritories().map((t) => [t.currency, 1.5]));
    liveRates(rates);
    storePriceColumn.mockReset();
    storePriceColumn.mockReturnValue({ table: null, column: { on: false, onToggle: vi.fn(), store: 'App Store' } });
    const harness = await openApple();
    const select = find(harness.tree, (el) => el.type === Select && findAll(el.props.children, (c) => (c.props as { id?: string }).id === 'base-region').length > 0, 'base region select');
    harness.act(() => (select.props.onValueChange as (v: string) => void)('GBR'));
    await harness.settle();
    const [path, , , , anchor] = storePriceColumn.mock.calls.at(-1)!;
    expect(path).toBe('/api/apple/products/coins_100/store-rates?anchor=base&territory=GB');
    expect(anchor).toEqual({ territory: 'GB', currency: 'GBP', price: '4.99' });
  });
});

describe('BulkPricingModal (Google Play): no App Store request', () => {
  it('never enables the App Store app-price query for a Google product', async () => {
    appleAppPrice.mockClear();
    await openModal();
    expect(appleAppPrice).toHaveBeenCalled();
    expect(appleAppPrice.mock.calls.every(([enabled]) => enabled === false)).toBe(true);
  });
});

describe('BulkPricingModal: the review\'s "Store price" column (PRI-267)', () => {
  beforeEach(() => {
    toast.error.mockReset();
    apiFetch.mockReset();
    apiFetch.mockResolvedValue({ ok: false, json: async () => ({ success: false }) });
    regionCurrencies.mockReset();
    regionCurrencies.mockReturnValue({ data: { currencies: { AR: 'USD' } } });
    storePriceColumn.mockReset();
  });

  it("asks for Play's conversion of the base region's current price (US USD 4.99), for the selected package, and hands the switch to the review", async () => {
    const column = { on: false, onToggle: vi.fn(), store: 'Google Play' };
    storePriceColumn.mockReturnValue({ table: null, column });
    const harness = await openModal();
    expect(storePriceColumn).toHaveBeenCalledWith('/api/region-currencies?price=USD%204.99&region=US', 'com.example.app', 'Google Play', 'US has no current price to convert', null);
    harness.act(() => (applyButton(harness.tree).props.onClick as () => void)());
    const dialog = review(harness.tree);
    expect(dialog.props.storePrice).toBe(column);
    // switched off: no row carries a store figure
    expect((dialog.props.changes as Array<{ store?: unknown }>).every((c) => c.store === undefined)).toBe(true);
  });

  it('switched on: each row shows the store figure in its own currency and the difference; no figure or another currency is "–"', async () => {
    const table = {
      store: 'google-play',
      anchor: { territory: 'US', currency: 'USD', price: '4.99' },
      readAt: '2026-12-31T00:00:00.000Z',
      prices: { US: { currency: 'USD', price: '4.99' }, DZ: { currency: 'DZD', price: '250' }, AR: { currency: 'ARS', price: '5000' } },
    };
    storePriceColumn.mockReturnValue({ table, column: { on: true, onToggle: vi.fn(), store: 'Google Play' } });
    const harness = await openModal();
    harness.act(() => (applyButton(harness.tree).props.onClick as () => void)());
    const changes = review(harness.tree).props.changes as Array<{ id: string; after: string; store?: { text: string; differenceText: string; reason?: string } }>;
    // the base region (US) keeps its price, so it isn't in the review
    const dz = changes.find((c) => c.id === 'DZ')!;
    expect(dz.after).toContain('220.99');
    expect(dz.store).toEqual({ text: 'DZD 250', difference: '-11.6', differenceText: '−11.6%' });
    // AR is priced in USD now; the store's ARS figure is never converted
    const ar = changes.find((c) => c.id === 'AR')!;
    expect(ar.store).toEqual({ text: '–', difference: null, differenceText: '', reason: "The store's figure is in ARS" });
    const others = changes.filter((c) => c.id !== 'DZ' && c.id !== 'AR');
    expect(others.length).toBeGreaterThan(0);
    expect(others.every((c) => c.store?.text === '–')).toBe(true);
  });
});
