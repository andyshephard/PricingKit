import { describe, it, expect, vi, beforeEach } from 'vitest';
import { HeaderTokenSource } from '../../token-source';

vi.mock('../client', () => ({ googlePlayFetch: vi.fn() }));

import { googlePlayFetch } from '../client';
import { updateBasePlanPrices, deleteBasePlanRegionPrice } from '../subscriptions';
import { updateInAppProductPrices } from '../products';
import { explainInvalidCurrency, liveRegionsFrom, REGION_CURRENCY_CHANGED } from '../region-currencies';
import { ApiError } from '../../utils/api-error';

const fetchMock = vi.mocked(googlePlayFetch);
const tokens = new HeaderTokenSource('google', 'test-access-token', 'test@example.iam.gserviceaccount.com');
const PKG = 'com.example.app';

// Play moved Argentina from ARS to USD at regions version 2025/03
const LIVE = {
  regionVersion: { version: '2025/03' },
  convertedRegionPrices: {
    US: { regionCode: 'US', price: { currencyCode: 'USD', units: '1' } },
    AR: { regionCode: 'AR', price: { currencyCode: 'USD', units: '1' } },
    DE: { regionCode: 'DE', price: { currencyCode: 'EUR', units: '1' } },
  },
};

type Options = { method?: string; query?: Record<string, unknown>; body?: unknown };

function serve(resource: unknown, patch: (options: Options) => unknown = (o) => o.body) {
  const snapshot = JSON.stringify(resource);
  fetchMock.mockImplementation(async (_c, path, options) => {
    if (path.endsWith('/pricing:convertRegionPrices')) return structuredClone(LIVE) as never;
    if (options?.method === 'PATCH') return patch(options as Options) as never;
    return JSON.parse(snapshot);
  });
}

const patches = () => fetchMock.mock.calls.filter((c) => (c[2] as Options | undefined)?.method === 'PATCH').map((c) => c[2] as Options);

function subscription() {
  return {
    packageName: PKG,
    productId: 'premium',
    basePlans: [
      {
        basePlanId: 'monthly',
        regionalConfigs: [
          { regionCode: 'US', newSubscriberAvailability: true, price: { currencyCode: 'USD', units: '9', nanos: 990000000 } },
          { regionCode: 'AR', newSubscriberAvailability: true, price: { currencyCode: 'ARS', units: '9999' } },
          { regionCode: 'DE', newSubscriberAvailability: true, price: { currencyCode: 'EUR', units: '8', nanos: 990000000 } },
        ],
      },
    ],
  };
}

function product(version: string | undefined) {
  return {
    packageName: PKG,
    productId: 'coins',
    ...(version ? { regionsVersion: { version } } : {}),
    purchaseOptions: [
      {
        purchaseOptionId: 'default',
        regionalPricingAndAvailabilityConfigs: [
          { regionCode: 'US', availability: 'AVAILABLE', price: { currencyCode: 'USD', units: '1', nanos: 990000000 } },
          { regionCode: 'AR', availability: 'AVAILABLE', price: { currencyCode: 'ARS', units: '1999' } },
        ],
      },
    ],
  };
}

beforeEach(() => {
  fetchMock.mockReset();
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

describe('liveRegionsFrom', () => {
  it("reads each region's currency and the regions version from a price conversion", () => {
    expect(liveRegionsFrom(LIVE)).toEqual({ version: '2025/03', currencies: { US: 'USD', AR: 'USD', DE: 'EUR' } });
    expect(liveRegionsFrom(undefined)).toEqual({ currencies: {} });
  });

  it("reads each region's local tax factor, price / (price - tax), from the same conversion (PRI-265)", () => {
    const live = liveRegionsFrom({
      convertedRegionPrices: {
        US: { regionCode: 'US', price: { currencyCode: 'USD', units: '100' }, taxAmount: { currencyCode: 'USD', units: '0' } },
        DE: { regionCode: 'DE', price: { currencyCode: 'EUR', units: '109', nanos: 990000000 }, taxAmount: { currencyCode: 'EUR', units: '17', nanos: 560000000 } },
        GB: { regionCode: 'GB', price: { currencyCode: 'GBP', units: '95', nanos: 990000000 } },
        FR: { regionCode: 'FR', price: { currencyCode: 'EUR', units: '110' }, taxAmount: { currencyCode: 'USD', units: '20' } },
      },
    } as never, 100);
    expect(live.taxFactors?.US).toBe(1);
    expect(live.taxFactors?.DE).toBeCloseTo(109.99 / 92.43, 10);
    // no taxAmount is no figure (never "no tax"); a tax in another currency isn't used
    expect(live.taxFactors).not.toHaveProperty('GB');
    expect(live.taxFactors).not.toHaveProperty('FR');
  });
});

describe('base plan edits after a region billing currency change (AR ARS -> USD)', () => {
  it('refuses an edit of another region, naming AR and sending nothing (never Google\'s raw error)', async () => {
    serve(subscription());
    const edit = updateBasePlanPrices(tokens, PKG, 'premium', 'monthly', [{ regionCode: 'US', price: { currencyCode: 'USD', units: '10' } }]);
    await expect(edit).rejects.toMatchObject({ status: 409, code: REGION_CURRENCY_CHANGED });
    await expect(edit).rejects.toThrow(/AR: billing now in USD \(was ARS 9999\)/);
    await expect(edit).rejects.toThrow(/Set a price in the new currency for AR/);
    expect(patches()).toHaveLength(0);
  });

  it('sends the edit when it also gives AR a USD price', async () => {
    serve(subscription());
    await updateBasePlanPrices(tokens, PKG, 'premium', 'monthly', [
      { regionCode: 'US', price: { currencyCode: 'USD', units: '10' } },
      { regionCode: 'AR', price: { currencyCode: 'USD', units: '4', nanos: 990000000 } },
    ]);
    const [patch] = patches();
    expect(patch.query!['regionsVersion.version']).toBe('2025/03');
    const configs = (patch.body as { basePlans: Array<{ regionalConfigs: Array<{ regionCode: string; price: unknown }> }> }).basePlans[0].regionalConfigs;
    expect(configs.find((c) => c.regionCode === 'AR')!.price).toEqual({ currencyCode: 'USD', units: '4', nanos: 990000000 });
  });

  it('refuses a new AR price in the old currency, naming the region', async () => {
    serve(subscription());
    const edit = updateBasePlanPrices(tokens, PKG, 'premium', 'monthly', [{ regionCode: 'AR', price: { currencyCode: 'ARS', units: '12000' } }]);
    await expect(edit).rejects.toThrow(/AR is billed in USD now, but its new price is in ARS/);
    expect(patches()).toHaveLength(0);
  });

  it('lets AR itself be removed', async () => {
    serve(subscription());
    await deleteBasePlanRegionPrice(tokens, PKG, 'premium', 'monthly', 'AR');
    expect(patches()).toHaveLength(1);
  });

  it('does not judge a reviewed plan sent at another regions version', async () => {
    serve(subscription());
    await updateBasePlanPrices(tokens, PKG, 'premium', 'monthly', [{ regionCode: 'US', price: { currencyCode: 'USD', units: '10' } }], {}, { regionsVersion: '2024/02' });
    expect(patches()[0].query!['regionsVersion.version']).toBe('2024/02');
  });

  it("rewrites Google's own refusal to name the region", async () => {
    serve(subscription(), () => {
      throw new ApiError('Invalid currency for region code AR at the specified regions version 2025/03. Expected USD but got ARS.', { status: 400, platform: 'google' });
    });
    const edit = updateBasePlanPrices(tokens, PKG, 'premium', 'monthly', [{ regionCode: 'US', price: { currencyCode: 'USD', units: '10' } }], {}, {
      liveRegions: { version: '2025/03', currencies: {} },
    });
    await expect(edit).rejects.toMatchObject({ status: 409, code: REGION_CURRENCY_CHANGED });
    await expect(edit).rejects.toThrow(/bills AR in USD at regions version 2025\/03, but the price sent is in ARS/);
  });
});

describe('one-time product edits after a region billing currency change', () => {
  it('refuses an edit of another region at the current version, naming AR', async () => {
    serve(product('2025/03'));
    const edit = updateInAppProductPrices(tokens, PKG, 'coins', { US: { currencyCode: 'USD', units: '2' } });
    await expect(edit).rejects.toMatchObject({ code: REGION_CURRENCY_CHANGED });
    await expect(edit).rejects.toThrow(/AR: billing now in USD \(was ARS 1999\)/);
    expect(patches()).toHaveLength(0);
  });

  it("keeps the product's own older version when no region adopts a new currency, leaving AR's old currency for Google to judge", async () => {
    serve(product('2022/02'));
    await updateInAppProductPrices(tokens, PKG, 'coins', { US: { currencyCode: 'USD', units: '2' } });
    const [patch] = patches();
    expect(patch.query!['regionsVersion.version']).toBe('2022/02');
    // Not refused by PricingKit: currencies at an older version can't be judged (docs: "by PricingKit or by Google Play")
    const configs = (patch.body as { purchaseOptions: Array<{ regionalPricingAndAvailabilityConfigs: Array<{ regionCode: string; price: unknown }> }> })
      .purchaseOptions[0].regionalPricingAndAvailabilityConfigs;
    expect(configs.find((c) => c.regionCode === 'AR')!.price).toEqual({ currencyCode: 'ARS', units: '1999' });
  });

  it("moves to Play's current version when the edit gives AR its new currency", async () => {
    serve(product('2022/02'));
    await updateInAppProductPrices(tokens, PKG, 'coins', { AR: { currencyCode: 'USD', units: '1', nanos: 990000000 } });
    expect(patches()[0].query!['regionsVersion.version']).toBe('2025/03');
  });
});

describe('explainInvalidCurrency', () => {
  it('leaves other errors alone', () => {
    const other = new Error('Price for region XX is required.');
    expect(explainInvalidCurrency(other)).toBe(other);
  });
});

describe('Play USD rates (store conversion for strategies without a live rate, PRI-197)', () => {
  it('converts USD 100 and derives each region\'s units per USD with Play\'s tax taken out', async () => {
    const { fetchLiveRegions, PLAY_RATE_PROBE_USD } = await import('../region-currencies');
    fetchMock.mockResolvedValue({
      regionVersion: { version: '2025/03' },
      convertedRegionPrices: {
        US: { regionCode: 'US', price: { currencyCode: 'USD', units: '100' } },
        DE: { regionCode: 'DE', price: { currencyCode: 'EUR', units: '109', nanos: 990000000 }, taxAmount: { currencyCode: 'EUR', units: '17', nanos: 560000000 } },
        JP: { regionCode: 'JP', price: { currencyCode: 'JPY', units: '15800' }, taxAmount: { currencyCode: 'JPY', units: '1436' } },
        XX: { regionCode: 'XX', price: { currencyCode: 'ZZZ', units: '0' } },
      },
    } as never);
    const live = await fetchLiveRegions(tokens, PKG);
    expect(PLAY_RATE_PROBE_USD).toBe(100);
    expect(fetchMock.mock.calls[0][2]).toMatchObject({ body: { price: { currencyCode: 'USD', units: '100' } } });
    expect(live.currencies).toEqual({ US: 'USD', DE: 'EUR', JP: 'JPY', XX: 'ZZZ' });
    expect(live.usdRates?.US).toEqual({ currency: 'USD', unitsPerUsd: 1 });
    expect(live.usdRates?.DE.currency).toBe('EUR');
    expect(live.usdRates?.DE.unitsPerUsd).toBeCloseTo(0.9243, 6);
    expect(live.usdRates?.JP.unitsPerUsd).toBeCloseTo(143.64, 6);
    // a zero (or unreadable) conversion gives no rate, never 1.0
    expect(live.usdRates?.XX).toBeUndefined();
  });

  it('a tax amount in another currency than the price is not subtracted from it (no rate)', () => {
    const live = liveRegionsFrom(
      { convertedRegionPrices: { DE: { regionCode: 'DE', price: { currencyCode: 'EUR', units: '110' }, taxAmount: { currencyCode: 'USD', units: '1' } } } } as never,
      100
    );
    expect(live.usdRates?.DE).toBeUndefined();
  });
});
