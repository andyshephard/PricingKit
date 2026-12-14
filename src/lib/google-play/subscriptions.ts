import { googlePlayFetch } from './client';
import { ApiError } from '../utils/api-error';
import { assertExpectedPrices } from './expected-prices';
import { assertRegionCurrencies, fetchLiveRegions, type LiveRegions } from './region-currencies';
import { explainPlayPriceRefusal, fitChangedPlayPrices } from './price-range';
import type { PlayPriceRangeWarning } from '../pricing/play-price-ranges';
import type { RequestContext } from '../utils/request-budget';
import type { TokenSource } from '../token-source';
import type {
  Subscription,
  BasePlan,
  RegionalBasePlanConfig,
  RegionsVersion,
  Money,
} from './types';

interface GoogleApiSubscription extends Subscription {
  regionsVersion?: RegionsVersion;
}

interface SubscriptionListResponse {
  subscriptions?: GoogleApiSubscription[];
  nextPageToken?: string;
}

interface SubscriptionUpdateRequestBody {
  packageName: string;
  productId: string;
  basePlans?: BasePlan[];
}

/** Where a base plan PATCH gets `regionsVersion.version` from */
export interface RegionsVersionOptions {
  /** The version to send (e.g. the one recorded in a reviewed plan) */
  regionsVersion?: string;
  /** updateBasePlanPrices / deleteBasePlanRegionPrice: write only if these regions still have exactly these prices (null: no price), else PRICE_CHANGED */
  expected?: Record<string, Money | null>;
  /** Play's current regions version and region currencies, if the caller already read them (else one price conversion) */
  liveRegions?: LiveRegions;
  /** updateBasePlanPrices, given (edit routes): changed prices below Google's published minimum are raised to it, and the notes are pushed here */
  priceRangeWarnings?: PlayPriceRangeWarning[];
}

/**
 * Play's current regions version, from a price conversion's `regionVersion`
 * (a read-only POST). The Subscription resource has no regionsVersion field
 * in the Android Publisher v3 discovery document, so it can't come from there.
 * Undefined when Play reports none.
 */
export async function fetchCurrentRegionsVersion(
  tokens: TokenSource,
  packageName: string,
  ctx: RequestContext = {}
): Promise<string | undefined> {
  return (await fetchLiveRegions(tokens, packageName, ctx)).version;
}

function notFound(message: string): ApiError {
  return new ApiError(message, { status: 404, code: 'NOT_FOUND', platform: 'google', retryable: false });
}

/**
 * `regionsVersion.version` for a base plan PATCH, which Google requires:
 * the caller's (a plan's recorded version), else one the resource reports
 * (none does today), else Play's current one from a price conversion. Never a
 * hard-coded guess: if Play reports none, the edit is refused.
 */
function resolveRegionsVersion(subscription: GoogleApiSubscription, options: RegionsVersionOptions, live: LiveRegions): string {
  const version = options.regionsVersion ?? subscription.regionsVersion?.version ?? live.version;
  if (!version) {
    throw new ApiError('Google Play reported no regions version, which a base plan price edit needs; nothing was changed', {
      status: 422,
      code: 'NO_REGIONS_VERSION',
      platform: 'google',
      retryable: false,
    });
  }
  return version;
}

async function patchBasePlanRegionalConfigs(
  tokens: TokenSource,
  packageName: string,
  productId: string,
  subscription: GoogleApiSubscription,
  basePlanId: string,
  regionalConfigs: RegionalBasePlanConfig[],
  changed: ReadonlySet<string>,
  ctx: RequestContext = {},
  options: RegionsVersionOptions = {}
): Promise<GoogleApiSubscription> {
  // One price conversion gives Play's current version and every region's
  // billing currency (skipped when the caller passes them in)
  const live = options.liveRegions ?? (await fetchLiveRegions(tokens, packageName, ctx));
  const regionsVersion = resolveRegionsVersion(subscription, options, live);
  // At Play's current version, a region whose billing currency changed must be
  // sent in the new one: refuse naming it rather than let Google refuse with
  // its raw "Invalid currency for region code". Other versions can't be judged.
  if (live.version && regionsVersion === live.version) assertRegionCurrencies(regionalConfigs, live, changed);
  // Only the target base plan's regionalConfigs change. Every other field
  // (including otherRegionsConfig) and every other base plan is sent back
  // exactly as fetched, because updateMask=basePlans replaces the whole list.
  const updatedBasePlans = subscription.basePlans?.map(bp =>
    bp.basePlanId === basePlanId ? { ...bp, regionalConfigs } : bp
  );

  const requestBody: SubscriptionUpdateRequestBody = {
    packageName,
    productId,
    basePlans: updatedBasePlans,
  };

  try {
    return await googlePlayFetch<GoogleApiSubscription>(
      tokens,
      `/androidpublisher/v3/applications/${encodeURIComponent(packageName)}/subscriptions/${encodeURIComponent(productId)}`,
      {
        budget: ctx.budget,
        method: 'PATCH',
        query: {
          'regionsVersion.version': regionsVersion,
          updateMask: 'basePlans',
        },
        body: requestBody,
      }
    );
  } catch (error) {
    throw explainPlayPriceRefusal(error);
  }
}

export async function listSubscriptions(
  tokens: TokenSource,
  packageName: string,
  ctx: RequestContext = {}
): Promise<Subscription[]> {
  const subscriptions: Subscription[] = [];
  let pageToken: string | undefined;

  do {
    const response = await googlePlayFetch<SubscriptionListResponse>(
      tokens,
      `/androidpublisher/v3/applications/${encodeURIComponent(packageName)}/subscriptions`,
      {
        budget: ctx.budget,
        query: {
          pageSize: 100,
          pageToken,
        },
      }
    );

    if (response.subscriptions) {
      subscriptions.push(...response.subscriptions);
    }

    pageToken = response.nextPageToken ?? undefined;
  } while (pageToken);

  return subscriptions;
}

export async function getSubscription(
  tokens: TokenSource,
  packageName: string,
  productId: string,
  ctx: RequestContext = {}
): Promise<Subscription | null> {
  try {
    const subscription = await googlePlayFetch<GoogleApiSubscription>(
      tokens,
      `/androidpublisher/v3/applications/${encodeURIComponent(packageName)}/subscriptions/${encodeURIComponent(productId)}`,
      { budget: ctx.budget }
    );

    return subscription;
  } catch (error: unknown) {
    if (error && typeof error === 'object' && 'code' in error && error.code === 404) {
      return null;
    }
    throw error;
  }
}

export async function getBasePlan(
  tokens: TokenSource,
  packageName: string,
  productId: string,
  basePlanId: string,
  ctx: RequestContext = {}
): Promise<BasePlan | null> {
  const subscription = await getSubscription(tokens, packageName, productId, ctx);
  if (!subscription) {
    return null;
  }
  return subscription.basePlans?.find(bp => bp.basePlanId === basePlanId) || null;
}

export async function updateBasePlanPrices(
  tokens: TokenSource,
  packageName: string,
  productId: string,
  basePlanId: string,
  requestedConfigs: RegionalBasePlanConfig[],
  ctx: RequestContext = {},
  options: RegionsVersionOptions = {}
): Promise<BasePlan> {
  const subscription = await getSubscription(tokens, packageName, productId, ctx);
  if (!subscription) {
    throw notFound(`Subscription ${productId} not found`);
  }

  const basePlan = subscription.basePlans?.find(bp => bp.basePlanId === basePlanId);
  if (!basePlan) {
    throw notFound(`Base plan ${basePlanId} not found in subscription ${productId}`);
  }
  const currentPrices = Object.fromEntries((basePlan.regionalConfigs || []).map((c) => [c.regionCode, c.price]));
  assertExpectedPrices(currentPrices, options.expected);
  let regionalConfigs = requestedConfigs;
  if (options.priceRangeWarnings) {
    const fitted = fitChangedPlayPrices(Object.fromEntries(requestedConfigs.map((c) => [c.regionCode, c.price])), currentPrices, options.priceRangeWarnings);
    regionalConfigs = requestedConfigs.map((c) => ({ ...c, price: fitted[c.regionCode] }));
  }

  // Change only the regions the caller passed in. Existing regions keep their
  // position, availability and any other fields; regions not in the request
  // are sent back as fetched. No fill-in of unconfigured regions: if Google
  // needs more (e.g. a USD/EUR price backing otherRegionsConfig), its own
  // validation error is surfaced instead of us guessing prices.
  const incoming = new Map<string, RegionalBasePlanConfig>();
  for (const config of regionalConfigs) {
    incoming.set(config.regionCode, config);
  }

  const updatedConfigs: RegionalBasePlanConfig[] = (basePlan.regionalConfigs || []).map(existing => {
    const update = incoming.get(existing.regionCode);
    if (!update) {
      return existing;
    }
    incoming.delete(existing.regionCode);
    return {
      ...existing,
      price: update.price,
      newSubscriberAvailability: update.newSubscriberAvailability ?? existing.newSubscriberAvailability,
    };
  });

  // Regions not yet configured on the base plan: open to new subscribers
  // unless the caller says otherwise.
  for (const config of incoming.values()) {
    updatedConfigs.push({
      ...config,
      newSubscriberAvailability: config.newSubscriberAvailability ?? true,
    });
  }

  const response = await patchBasePlanRegionalConfigs(
    tokens,
    packageName,
    productId,
    subscription,
    basePlanId,
    updatedConfigs,
    new Set(regionalConfigs.map((c) => c.regionCode)),
    ctx,
    options
  );

  return response.basePlans?.find(bp => bp.basePlanId === basePlanId) || basePlan;
}

export async function deleteBasePlanRegionPrice(
  tokens: TokenSource,
  packageName: string,
  productId: string,
  basePlanId: string,
  regionCode: string,
  ctx: RequestContext = {},
  options: RegionsVersionOptions = {}
): Promise<BasePlan> {
  const subscription = await getSubscription(tokens, packageName, productId, ctx);
  if (!subscription) {
    throw notFound(`Subscription ${productId} not found`);
  }

  const basePlan = subscription.basePlans?.find(bp => bp.basePlanId === basePlanId);
  if (!basePlan) {
    throw notFound(`Base plan ${basePlanId} not found`);
  }

  const existingConfigs = basePlan.regionalConfigs || [];
  assertExpectedPrices(Object.fromEntries(existingConfigs.map((c) => [c.regionCode, c.price])), options.expected);
  if (!existingConfigs.some(config => config.regionCode === regionCode)) {
    throw Object.assign(
      new Error(`Region ${regionCode} is not configured on base plan ${basePlanId}`),
      { code: 404 }
    );
  }

  // Remove exactly this region; every other region is sent back unchanged and
  // nothing is filled in. Google may refuse (e.g. a region that still has
  // subscribers, or the last USD/EUR price backing otherRegionsConfig); that
  // error propagates as-is so the user sees Google's reason.
  const filteredConfigs = existingConfigs.filter(config => config.regionCode !== regionCode);

  const response = await patchBasePlanRegionalConfigs(
    tokens,
    packageName,
    productId,
    subscription,
    basePlanId,
    filteredConfigs,
    new Set<string>(),
    ctx,
    options
  );

  return response.basePlans?.find(bp => bp.basePlanId === basePlanId) || basePlan;
}
