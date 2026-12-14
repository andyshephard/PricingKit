import { googlePlayFetch } from './client';
import type { RequestContext } from '../utils/request-budget';
import type { InAppProduct, Money } from './types';
import type { TokenSource } from '../token-source';
import { amountInCurrency, currencyScale, isZeroDecimalCurrency, roundDownToPriceEnding } from '../pricing/rounding';
import { addDecimal, decimalFromNumber, decimalToMoney, divideDecimal, isNegativeDecimal, moneyToDecimal, multiplyDecimal } from '../pricing/decimal';
import { assertExpectedPrices } from './expected-prices';
import { assertRegionCurrencies, fetchLiveRegions, type LiveRegions } from './region-currencies';
import { explainPlayPriceRefusal, fitChangedPlayPrices } from './price-range';
import type { PlayPriceRangeWarning } from '../pricing/play-price-ranges';
import { ApiError } from '../utils/api-error';

// Type for regional pricing config
interface RegionalPricingConfig {
  regionCode?: string;
  price?: {
    currencyCode?: string;
    units?: string;
    nanos?: number;
  };
  availability?: string;
}

// Type for purchase option
interface PurchaseOption {
  purchaseOptionId?: string;
  state?: string;
  regionalPricingAndAvailabilityConfigs?: RegionalPricingConfig[];
}

interface OneTimeProductListing {
  title?: string;
  description?: string;
  languageCode?: string;
}

interface OneTimeProduct {
  productId?: string;
  packageName?: string;
  listings?: Record<string, OneTimeProductListing> | OneTimeProductListing[];
  purchaseOptions?: PurchaseOption[];
  regionsVersion?: { version?: string };
}

interface OneTimeProductListResponse {
  oneTimeProducts?: OneTimeProduct[];
  nextPageToken?: string;
}

/**
 * The regions version a one-time product PATCH sends. The product's own
 * version is kept, so an edit never silently moves it onto a newer region set,
 * unless the edit sets a region in the currency Play bills it in now while
 * its stored price is in another (a billing currency change being applied):
 * that needs Play's current version. A product without a version gets Play's
 * current one; none at all refuses the edit (no hard-coded guess).
 */
function resolveRegionsVersion(
  product: OneTimeProduct,
  stored: RegionalPricingConfig[],
  configs: RegionalPricingConfig[],
  changed: ReadonlySet<string>,
  live: LiveRegions
): string {
  const storedCurrency = new Map(stored.map((c) => [c.regionCode, c.price?.currencyCode]));
  const adoptsNewCurrency = configs.some((c) => {
    if (!c.regionCode || !changed.has(c.regionCode)) return false;
    const now = live.currencies[c.regionCode];
    return Boolean(now) && c.price?.currencyCode === now && storedCurrency.get(c.regionCode) !== undefined && storedCurrency.get(c.regionCode) !== now;
  });
  const version = adoptsNewCurrency ? live.version : product.regionsVersion?.version || live.version;
  if (!version) {
    throw new ApiError('Google Play reported no regions version, which a one-time product price edit needs; nothing was changed', {
      status: 422,
      code: 'NO_REGIONS_VERSION',
      platform: 'google',
      retryable: false,
    });
  }
  return version;
}

// Convert Google's OneTimeProduct to our InAppProduct type
function convertOneTimeProduct(product: OneTimeProduct): InAppProduct {
  const prices: Record<string, Money> = {};
  let defaultPrice: Money | undefined;
  let status: InAppProduct['status'] = 'active';

  const purchaseOptions = product.purchaseOptions;

  if (purchaseOptions && purchaseOptions.length > 0) {
    const firstOption = purchaseOptions[0];

    if (firstOption.state) {
      const stateStr = firstOption.state.toLowerCase();
      if (stateStr === 'active' || stateStr === 'inactive' || stateStr === 'statusUnspecified') {
        status = stateStr as InAppProduct['status'];
      }
    }

    const regionalConfigs = firstOption.regionalPricingAndAvailabilityConfigs;
    if (regionalConfigs && Array.isArray(regionalConfigs)) {
      for (const config of regionalConfigs) {
        if (config.regionCode && config.price) {
          prices[config.regionCode] = {
            currencyCode: config.price.currencyCode || 'USD',
            units: config.price.units || '0',
            nanos: config.price.nanos,
          };

          if (config.regionCode === 'US' && !defaultPrice) {
            defaultPrice = {
              currencyCode: config.price.currencyCode || 'USD',
              units: config.price.units || '0',
              nanos: config.price.nanos,
            };
          }
        }
      }
    }
  }

  if (!defaultPrice && Object.keys(prices).length > 0) {
    const firstRegion = Object.keys(prices)[0];
    defaultPrice = prices[firstRegion];
  }

  // listings can come back as a map (legacy) or array (new API). Normalise to a map.
  const rawListings = product.listings;
  const listings: Record<string, { title: string; description: string }> = {};
  if (rawListings) {
    if (Array.isArray(rawListings)) {
      for (const entry of rawListings) {
        const lang = entry.languageCode || 'en-US';
        listings[lang] = {
          title: entry.title || '',
          description: entry.description || '',
        };
      }
    } else {
      for (const [lang, listing] of Object.entries(rawListings)) {
        listings[lang] = {
          title: listing.title || '',
          description: listing.description || '',
        };
      }
    }
  }

  return {
    sku: product.productId || '',
    packageName: '',
    status,
    purchaseType: 'managedUser',
    defaultPrice: defaultPrice || { currencyCode: 'USD', units: '0' },
    prices,
    listings,
    defaultLanguage: Object.keys(listings)[0] || 'en-US',
  };
}

export async function listInAppProducts(
  tokens: TokenSource,
  packageName: string,
  ctx: RequestContext = {}
): Promise<InAppProduct[]> {
  const products: InAppProduct[] = [];
  let pageToken: string | undefined;

  do {
    const response = await googlePlayFetch<OneTimeProductListResponse>(
      tokens,
      `/androidpublisher/v3/applications/${encodeURIComponent(packageName)}/oneTimeProducts`,
      {
        budget: ctx.budget,
        query: {
          pageSize: 100,
          pageToken,
        },
      }
    );

    if (response.oneTimeProducts) {
      for (const product of response.oneTimeProducts) {
        const converted = convertOneTimeProduct(product);
        converted.packageName = packageName;
        products.push(converted);
      }
    }

    pageToken = response.nextPageToken ?? undefined;
  } while (pageToken);

  return products;
}

export async function getInAppProduct(
  tokens: TokenSource,
  packageName: string,
  productId: string,
  ctx: RequestContext = {}
): Promise<InAppProduct | null> {
  try {
    const response = await googlePlayFetch<OneTimeProduct>(
      tokens,
      `/androidpublisher/v3/applications/${encodeURIComponent(packageName)}/oneTimeProducts/${encodeURIComponent(productId)}`,
      { budget: ctx.budget }
    );

    const converted = convertOneTimeProduct(response);
    converted.packageName = packageName;
    return converted;
  } catch (error: unknown) {
    if (error && typeof error === 'object' && 'code' in error && error.code === 404) {
      return null;
    }
    throw error;
  }
}

export async function getInAppProductRaw(
  tokens: TokenSource,
  packageName: string,
  productId: string,
  ctx: RequestContext = {}
): Promise<OneTimeProduct> {
  return googlePlayFetch<OneTimeProduct>(
    tokens,
    `/androidpublisher/v3/applications/${encodeURIComponent(packageName)}/oneTimeProducts/${encodeURIComponent(productId)}`,
    { budget: ctx.budget }
  );
}

export async function updateInAppProductPrices(
  tokens: TokenSource,
  packageName: string,
  productId: string,
  requestedPrices: Record<string, Money>,
  _defaultPrice?: Money,
  ctx: RequestContext = {},
  options: {
    expected?: Record<string, Money | null>;
    liveRegions?: LiveRegions;
    /** Given (edit routes): changed prices below Google's published minimum are raised to it, and the notes are pushed here */
    priceRangeWarnings?: PlayPriceRangeWarning[];
  } = {}
): Promise<InAppProduct> {
  // Fetch current product to preserve untouched fields and existing availability.
  const currentProduct = await getInAppProductRaw(tokens, packageName, productId, ctx);

  const purchaseOptions = currentProduct.purchaseOptions || [];
  if (purchaseOptions.length === 0) {
    throw new Error('Product has no purchase options configured');
  }

  const existingConfigs = purchaseOptions[0].regionalPricingAndAvailabilityConfigs || [];
  const currentPrices = Object.fromEntries(existingConfigs.filter((c) => c.regionCode).map((c) => [c.regionCode!, c.price as Money | undefined]));
  // With `expected`: nothing is written unless every one of those regions still has that price
  assertExpectedPrices(currentPrices, options.expected);
  const prices = options.priceRangeWarnings ? fitChangedPlayPrices(requestedPrices, currentPrices, options.priceRangeWarnings) : requestedPrices;

  // Only regions present in `prices` change. Every other region is re-sent
  // exactly as fetched (same object, same order). In particular a region that
  // came back without a price (or with a partial price) is never "repaired"
  // into USD 0: proto3 JSON omits zero/default fields, so the fetched shape is
  // already what Google considers valid, and inventing a USD price would either
  // be rejected (wrong currency for the region) or silently make it free.
  const remaining = new Map(Object.entries(prices));
  const updatedConfigs: RegionalPricingConfig[] = existingConfigs.map(existing => {
    const money = existing.regionCode ? remaining.get(existing.regionCode) : undefined;
    if (!existing.regionCode || !money) {
      return existing;
    }
    remaining.delete(existing.regionCode);
    return {
      ...existing,
      price: {
        currencyCode: money.currencyCode,
        units: money.units,
        nanos: money.nanos,
      },
    };
  });

  for (const [regionCode, money] of remaining) {
    updatedConfigs.push({
      regionCode,
      availability: 'AVAILABLE',
      price: {
        currencyCode: money.currencyCode,
        units: money.units,
        nanos: money.nanos,
      },
    });
  }

  purchaseOptions[0].regionalPricingAndAvailabilityConfigs = updatedConfigs;

  return patchPurchaseOptions(tokens, packageName, productId, currentProduct, existingConfigs, new Set(Object.keys(prices)), ctx, options.liveRegions);
}

/**
 * Remove one region from the product's first purchase option.
 *
 * The region is filtered out of `regionalPricingAndAvailabilityConfigs` and the
 * rest of the product is PATCHed back exactly as fetched. If Google refuses to
 * drop the region (for example because it would leave the purchase option
 * without any priced region), its error is propagated unchanged so the caller
 * can show Google's reason.
 */
export async function deleteRegionPrice(
  tokens: TokenSource,
  packageName: string,
  productId: string,
  regionCode: string,
  ctx: RequestContext = {},
  options: { expected?: Record<string, Money | null>; liveRegions?: LiveRegions } = {}
): Promise<InAppProduct> {
  const currentProduct = await getInAppProductRaw(tokens, packageName, productId, ctx);

  const purchaseOptions = currentProduct.purchaseOptions || [];
  if (purchaseOptions.length === 0) {
    throw new Error('Product has no purchase options configured');
  }

  const existingConfigs = purchaseOptions[0].regionalPricingAndAvailabilityConfigs || [];
  // With `expected`: nothing is removed unless those regions still have that price
  assertExpectedPrices(Object.fromEntries(existingConfigs.filter((c) => c.regionCode).map((c) => [c.regionCode!, c.price as Money | undefined])), options.expected);
  if (!existingConfigs.some(config => config.regionCode === regionCode)) {
    throw Object.assign(
      new Error(`Region ${regionCode} is not configured on product ${productId}`),
      { code: 404 }
    );
  }

  purchaseOptions[0].regionalPricingAndAvailabilityConfigs = existingConfigs.filter(
    config => config.regionCode !== regionCode
  );

  return patchPurchaseOptions(tokens, packageName, productId, currentProduct, existingConfigs, new Set<string>(), ctx, options.liveRegions);
}

async function patchPurchaseOptions(
  tokens: TokenSource,
  packageName: string,
  productId: string,
  product: OneTimeProduct,
  stored: RegionalPricingConfig[],
  changed: ReadonlySet<string>,
  ctx: RequestContext = {},
  liveRegions?: LiveRegions
): Promise<InAppProduct> {
  // One price conversion: Play's current version and each region's billing currency
  const live = liveRegions ?? (await fetchLiveRegions(tokens, packageName, ctx));
  const configs = product.purchaseOptions?.[0]?.regionalPricingAndAvailabilityConfigs ?? [];
  const regionsVersion = resolveRegionsVersion(product, stored, configs, changed, live);
  // At Play's current version every region must be in the currency Play bills
  // it in now: refuse naming the region rather than let Google refuse with its
  // raw "Invalid currency for region code". Older versions can't be judged.
  if (live.version && regionsVersion === live.version) assertRegionCurrencies(configs, live, changed);
  // Google's discovery doc lists the PATCH path as lowercase `onetimeproducts`,
  // even though every other one-time-product method is camelCase. Don't "fix" this.
  let response: OneTimeProduct;
  try {
    response = await googlePlayFetch<OneTimeProduct>(
      tokens,
      `/androidpublisher/v3/applications/${encodeURIComponent(packageName)}/onetimeproducts/${encodeURIComponent(productId)}`,
      {
        budget: ctx.budget,
        method: 'PATCH',
        query: {
          'regionsVersion.version': regionsVersion,
          updateMask: 'purchaseOptions',
        },
        body: product,
      }
    );
  } catch (error) {
    throw explainPlayPriceRefusal(error);
  }

  const converted = convertOneTimeProduct(response);
  converted.packageName = packageName;
  return converted;
}

export function calculateNewPrice(
  currentPrice: Money,
  operation: { type: 'fixed' | 'percentage' | 'round'; value?: number; roundTo?: number }
): Money {
  const parsedUnits = parseFloat(currentPrice.units);
  if (isNaN(parsedUnits) || !Number.isFinite(parsedUnits)) {
    throw new Error(`Invalid price units value: "${currentPrice.units}"`);
  }
  if (operation.type === 'percentage') return percentageOf(currentPrice, operation.value ?? 0);
  if (operation.type === 'fixed' && operation.value !== undefined) return fixedPrice(currentPrice.currencyCode, operation.value);
  const currentAmount = parsedUnits + (currentPrice.nanos ? currentPrice.nanos / 1_000_000_000 : 0);

  let newAmount: number;

  switch (operation.type) {
    case 'fixed':
      newAmount = currentAmount;
      break;
    case 'round':
      // Rounds DOWN to the nearest x.<roundTo> at or below the current price
      // (12.00 -> 11.99, 12.34 -> 11.99, 12.99 stays), so it never raises a
      // price. No-decimal currencies ignore roundTo and use 9/90 endings.
      newAmount = roundDownToPriceEnding(
        currentAmount,
        currentPrice.currencyCode,
        operation.roundTo ?? 0.99
      );
      break;
    default:
      newAmount = currentAmount;
  }

  newAmount = Math.max(0, newAmount);

  // No fractional amounts for JPY, KRW, etc.
  if (isZeroDecimalCurrency(currentPrice.currencyCode)) {
    newAmount = Math.round(newAmount);
  }

  let units = Math.floor(newAmount);
  let nanos = Math.round((newAmount - units) * 1_000_000_000);

  if (nanos > 999_999_999) {
    units += Math.floor(nanos / 1_000_000_000);
    nanos = nanos % 1_000_000_000;
  }

  return {
    currencyCode: currentPrice.currencyCode,
    units: units.toString(),
    nanos: nanos > 0 ? nanos : undefined,
  };
}

/**
 * current x (100 + percent) / 100 in Decimal maths, rounded half-up to the
 * currency's scale (2 decimals, 0 for JPY, KRW, ...): Play gets an amount it
 * accepts and the preview shows exactly what is written (9.99 +10% -> 10.99).
 * The percent itself is taken to 6 decimals.
 */
function percentageOf(currentPrice: Money, percent: number): Money {
  const current = moneyToDecimal(currentPrice.units, currentPrice.nanos);
  const factor = addDecimal('100', decimalFromNumber(percent, 6));
  let amount = divideDecimal(multiplyDecimal(current, factor), '100', currencyScale(currentPrice.currencyCode), 'half-up');
  if (isNegativeDecimal(amount)) amount = '0';
  const { units, nanos } = decimalToMoney(amount);
  return { currencyCode: currentPrice.currencyCode, units, nanos };
}

/**
 * A fixed price exactly as given, as Decimal (no float maths). More decimals
 * than the currency has (USD 4.999, JPY 100.5) throws: /api/bulk refuses
 * those with a 400 before anything is read, so this never rounds silently.
 */
function fixedPrice(currencyCode: string, value: number): Money {
  const fixed = amountInCurrency(value, currencyCode);
  if ('error' in fixed) throw new Error(fixed.error);
  const { units, nanos } = decimalToMoney(fixed.amount);
  return { currencyCode, units, nanos };
}
