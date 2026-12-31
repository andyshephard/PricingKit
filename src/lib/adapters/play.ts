// PlayAdapter: Google Play Developer API behind the core's PlatformAdapter
// interface. Covers base plan regional prices and one-time product prices.
// All ops on one product are written in a single PATCH (batchKey/applyMany),
// which changes only the regions named; everything else is sent back as fetched.
//
// Phase 3 adds subscription offers: reading them per base plan, planning
// them from offer specs, keeping them in step with a rules file (sync), and
// applying Play offer ops (create, patch, activate, deactivate,
// delete) for the executor.

import {
  decimalToMoney,
  deviationRatio,
  divideDecimal,
  compareDecimal,
  roundDecimal,
  DEFAULT_PLAY_COMMISSION,
  type ResolveOptions,
  invertOp,
  isDecimalString,
  moneyToDecimal,
  normalizeDecimal,
  productKey,
  subtractDecimal,
  currencyScale,
  isZeroDecimal,
  multiplyDecimal,
  type ApplyContext,
  type BasePriceOp,
  type OpResponse,
  type PlatformAdapter,
  type ProductPriceState,
  type ProductRef,
  type ResolveResult,
  type ResolveTarget,
  type TerritoryPriceState,
  changedPlayRegions,
  changedPlayOfferFields,
  classifyInAppOfferOp,
  findPlayRuleOffer,
  isPlayOfferOp,
  isInAppOfferOp,
  planInAppOfferChanges,
  planInAppOfferLifecycle,
  withInAppOffers,
  PLAY_ONE_TIME_OFFER_KIND,
  type InAppOfferPlanInput,
  type InAppOfferPlanPart,
  type InAppOfferSpec,
  changedInAppOfferRegions,
  changedPlayOneTimeOfferFields,
  isPlayDuration,
  planPlayOfferChanges,
  planPlayOfferLifecycle,
  planPlayOfferEdit,
  playOfferEditTargets,
  playOfferEditUsesStrategy,
  planPlayOfferSync,
  playPercentTargets,
  playRuleKey,
  playRuleTargets,
  playSpecPhase,
  projectedPlayBases,
  ruleProducts,
  playOfferStateMatches,
  storeOfferProblems,
  type AnyOfferOp,
  type AppRef,
  type ChangeSet,
  type OfferApplyContext,
  type OfferPlan,
  type OfferRules,
  type OfferSpec,
  type OfferSyncPlan,
  type PlayOfferOp,
  type InAppOfferOp,
  type PlayOneTimeOfferState,
  type PlayOfferPlanInput,
  type PlayOfferEdit,
  type PlayOfferState,
  type PlayPhasePricing,
  type PlayRuleProduct,
  type PlayRuleSnaps,
  type StoreOffer,
} from '@/lib/pricing';
import type { BasePlan, Money, RegionalBasePlanConfig, Subscription } from '@/lib/google-play/types';
import { assertTokenPlatform, type TokenSource } from '@/lib/token-source';
import {
  createSubscriptionOffer,
  deleteSubscriptionOffer,
  getSubscriptionOffer,
  listSubscriptionOffers,
  parsePlayOffer,
  patchSubscriptionOffer,
  playOfferResource,
  setSubscriptionOfferActive,
  type PlayOfferIdentity,
} from '@/lib/google-play/offers';
import {
  deleteOneTimeProductOffer,
  listOneTimeProductOffers,
  oneTimeOfferResource,
  parseOneTimeProductOffer,
  setOneTimeProductOfferActive,
  upsertOneTimeProductOffer,
  type OneTimeOfferIdentity,
} from '@/lib/google-play/one-time-offers';
import { deleteBasePlanRegionPrice, getSubscription, updateBasePlanPrices } from '@/lib/google-play/subscriptions';
import { deleteRegionPrice, getInAppProductRaw, updateInAppProductPrices } from '@/lib/google-play/products';
import { convertRegionPrices, type ConvertRegionPricesResponse } from '@/lib/google-play/pricing';
import type { StoreExchangeRates } from '@/lib/pricing/strategies';
import { BUILT_IN_CONVERSION_RATES, storeConversionRates, type ConversionRates } from '@/lib/pricing/currency-change';
import { assertRegionCurrencies, fetchLiveRegions, regionCurrencyMismatches, REGION_CURRENCY_CHANGED, type LiveRegions } from '@/lib/google-play/region-currencies';
import { explainPlayPriceRefusal, PRICE_OUT_OF_RANGE } from '@/lib/google-play/price-range';
import { checkPlayPriceRange } from '@/lib/pricing/play-price-ranges';
import { ApiError, getErrorStatus } from '@/lib/utils/api-error';
import { isBudgetExceeded, type RequestBudget } from '@/lib/utils/request-budget';

export interface PlayAdapterOptions {
  /** Bearer tokens for the Google Play Developer API */
  tokens: TokenSource;
  packageName: string;
  budget?: RequestBudget;
}

function notFound(message: string): ApiError {
  return new ApiError(message, { status: 404, code: 'NOT_FOUND', platform: 'google', retryable: false });
}

function moneyDecimal(price: { units?: string; nanos?: number } | undefined): string | undefined {
  if (!price) return undefined;
  try {
    return moneyToDecimal(price.units, price.nanos);
  } catch {
    return undefined;
  }
}

function toMoney(currency: string, amount: string): Money {
  return { currencyCode: currency, ...decimalToMoney(amount) };
}

function unsupported(message: string): ApiError {
  return new ApiError(message, { status: 422, code: 'UNSUPPORTED_OPERATION', platform: 'google', retryable: false });
}

function basePlanRef(product: ProductRef): { productId: string; basePlanId: string } {
  if (product.platform !== 'google' || product.type !== 'subscription') throw unsupported('Play offers belong to a Google Play base plan (subscription productId + basePlanId)');
  return { productId: product.productId, basePlanId: product.basePlanId };
}

function appMismatch(message: string): ApiError {
  return new ApiError(message, { status: 409, code: 'APP_MISMATCH', platform: 'google', retryable: false });
}

export class PlayAdapter implements PlatformAdapter {
  readonly platform = 'google' as const;
  private readonly tokens: TokenSource;
  private readonly packageName: string;
  private readonly budget?: RequestBudget;

  /** Subscriptions verified to belong to this app (productId -> base plan IDs) */
  private readonly verified = new Map<string, Set<string>>();
  /** Play's current regions version and region billing currencies: one price conversion per adapter */
  private liveRegionsRead?: Promise<LiveRegions>;
  /** One-time products read for their offers (productId -> first purchase option ID) */
  private readonly purchaseOptions = new Map<string, string>();

  constructor(options: PlayAdapterOptions) {
    assertTokenPlatform(options.tokens, 'google');
    this.tokens = options.tokens;
    this.packageName = options.packageName;
    this.budget = options.budget;
  }

  private get ctx() {
    return { budget: this.budget };
  }

  /**
   * Throws APP_MISMATCH unless a plan is for this adapter's app. A service
   * account can reach every app it was granted, so a plan made for one
   * package must never be applied through an adapter for another.
   */
  verifyApp(app: AppRef): void {
    if (!('packageName' in app) || app.packageName !== this.packageName) {
      throw appMismatch(`The plan is for ${'packageName' in app ? app.packageName : app.bundleId}, but this session is for ${this.packageName}`);
    }
  }

  /**
   * Throws unless the base plan (or one-time product) exists in this app:
   * the subscription is read from this package and must name it, and the
   * base plan must be one of its own. Checked once per subscription.
   */
  async verifyProduct(product: ProductRef): Promise<void> {
    if (product.platform !== 'google') throw new ApiError('Not a Google Play product', { status: 400, platform: 'google', retryable: false });
    if (product.type !== 'subscription') return; // one-time products are read and written by package and ID only
    let plans = this.verified.get(product.productId);
    if (!plans) {
      const subscription = await getSubscription(this.tokens, this.packageName, product.productId, this.ctx);
      if (!subscription) throw notFound(`Subscription ${product.productId} not found in ${this.packageName}`);
      if (subscription.packageName && subscription.packageName !== this.packageName) {
        throw appMismatch(`Subscription ${product.productId} belongs to ${subscription.packageName}, not ${this.packageName}`);
      }
      plans = new Set((subscription.basePlans ?? []).map((bp) => bp.basePlanId));
      this.verified.set(product.productId, plans);
    }
    if (!plans.has(product.basePlanId)) throw notFound(`Base plan ${product.productId}/${product.basePlanId} not found in ${this.packageName}`);
  }

  async fetchState(product: ProductRef): Promise<ProductPriceState> {
    if (product.platform !== 'google') throw new ApiError('Not a Google Play product', { status: 400, platform: 'google', retryable: false });
    const territories: Record<string, TerritoryPriceState> = {};
    const warnings: string[] = [];
    // Each region's billing currency now, from Play's live data. A stored price
    // in another currency means Play moved the region to a new currency: the
    // state says so (currency != current.currency) and plans price it anew.
    const live = await this.liveRegions();
    const add = (region: string, price: { currencyCode?: string; units?: string; nanos?: number } | undefined, availability?: string) => {
      const amount = moneyDecimal(price);
      if (!price?.currencyCode || amount === undefined) {
        warnings.push(`${region}: no readable price`);
        return;
      }
      territories[region] = {
        territory: region,
        currency: live.currencies[region] ?? price.currencyCode,
        current: { currency: price.currencyCode, amount },
        ...(availability ? { availability } : {}),
      };
    };

    if (product.type === 'subscription') {
      const subscription = await getSubscription(this.tokens, this.packageName, product.productId, this.ctx);
      const basePlan = subscription?.basePlans?.find((bp) => bp.basePlanId === product.basePlanId);
      if (!basePlan) throw notFound(`Base plan ${product.productId}/${product.basePlanId} not found`);
      for (const config of basePlan.regionalConfigs ?? []) {
        add(config.regionCode, config.price, config.newSubscriberAvailability === false ? 'NO_NEW_SUBSCRIBERS' : 'AVAILABLE');
      }
    } else {
      const raw = await getInAppProductRaw(this.tokens, this.packageName, product.productId, this.ctx);
      const options = raw.purchaseOptions ?? [];
      const option = product.purchaseOptionId ? options.find((o) => o.purchaseOptionId === product.purchaseOptionId) : options[0];
      if (!option) throw notFound(`Purchase option of ${product.productId} not found`);
      if (option !== options[0]) {
        throw new ApiError('Only the first purchase option can be edited', { status: 422, code: 'UNSUPPORTED_OPERATION', platform: 'google', retryable: false });
      }
      for (const config of option.regionalPricingAndAvailabilityConfigs ?? []) {
        if (config.regionCode) add(config.regionCode, config.price, config.availability);
      }
    }
    return { product, capturedAt: new Date().toISOString(), territories, ...(warnings.length > 0 ? { warnings } : {}) };
  }

  /**
   * Snap targets to prices Play would produce itself, with
   * monetization.convertRegionPrices. That endpoint takes a tax-exclusive
   * price and returns tax-inclusive regional prices (with the tax amount), so:
   * - customer price targets: one call learns each region's tax share, then
   *   each target is converted back to tax-exclusive and run through Play once
   *   more. Requests: 1 + one per distinct target.
   * - proceeds targets (options.measure "proceeds"): the tax-exclusive price
   *   that leaves `target` after the service fee is target / (1 - commission);
   *   it goes through Play once. Requests: one per distinct target.
   * Every resolved price carries Play's tax and the estimated proceeds,
   * (price - tax) x (1 - commission), commission defaulting to 15%.
   * Play has no price ladder, so snap modes don't apply.
   */
  async resolvePricePoints(product: ProductRef, targets: Record<string, ResolveTarget>, options: ResolveOptions = {}): Promise<ResolveResult> {
    if (product.platform !== 'google') throw new ApiError('Not a Google Play product', { status: 400, platform: 'google', retryable: false });
    const result: ResolveResult = { resolved: {}, unresolved: {} };
    const commission = options.commission ?? DEFAULT_PLAY_COMMISSION;
    if (!isDecimalString(commission) || compareDecimal(commission, '0') < 0 || compareDecimal(commission, '1') >= 0) {
      throw new ApiError(`Invalid commission ${JSON.stringify(commission)}: a fraction from 0 up to (not including) 1`, { status: 400, platform: 'google', retryable: false });
    }
    const keep = subtractDecimal('1', commission);
    const byProceeds = options.measure === 'proceeds';
    const entries = Object.entries(targets).filter(([territory, target]) => {
      if (isDecimalString(target.amount)) return true;
      result.unresolved[territory] = `Invalid amount ${JSON.stringify(target.amount)}`;
      return false;
    });
    if (entries.length === 0) return result;

    const convert = (currency: string, amount: string) =>
      convertRegionPrices(this.tokens, this.packageName, toMoney(currency, amount), this.ctx);

    // 1. Customer price targets: tax share per region, from any one conversion
    let probe: ConvertRegionPricesResponse | undefined;
    if (!byProceeds) {
      const [, firstTarget] = entries[0];
      probe = await convert(firstTarget.currency, normalizeDecimal(firstTarget.amount));
    }

    // 2. Convert each distinct tax-exclusive target
    const cache = new Map<string, Promise<ConvertRegionPricesResponse>>();
    for (const [territory, target] of entries) {
      const amount = normalizeDecimal(target.amount);
      let exclusive: string;
      if (byProceeds) {
        exclusive = divideDecimal(amount, keep, currencyScale(target.currency));
      } else {
        const probed = probe!.convertedRegionPrices?.[territory];
        const gross = moneyDecimal(probed?.price);
        const tax = moneyDecimal(probed?.taxAmount) ?? '0';
        if (!probed || gross === undefined) {
          result.unresolved[territory] = `Play returned no converted price for ${territory}`;
          continue;
        }
        if (probed.price.currencyCode !== target.currency) {
          result.unresolved[territory] = `${territory} is priced in ${probed.price.currencyCode}, target is ${target.currency}`;
          continue;
        }
        const net = subtractDecimal(gross, tax);
        // The tax-exclusive input that should come back as `amount`: amount * net / gross
        exclusive = isZeroDecimal(gross) ? amount : divideDecimal(multiplyDecimal(amount, net), gross, currencyScale(target.currency));
      }
      const key = `${target.currency} ${exclusive}`;
      if (!cache.has(key)) cache.set(key, convert(target.currency, exclusive));
      const converted = (await cache.get(key)!).convertedRegionPrices?.[territory];
      const snapped = moneyDecimal(converted?.price);
      if (!converted || snapped === undefined || converted.price.currencyCode !== target.currency) {
        result.unresolved[territory] = converted && converted.price?.currencyCode !== target.currency
          ? `${territory} is priced in ${converted.price?.currencyCode}, target is ${target.currency}`
          : `Play returned no usable price for ${territory}`;
        continue;
      }
      const tax = moneyDecimal(converted.taxAmount) ?? '0';
      const proceeds = roundDecimal(multiplyDecimal(subtractDecimal(snapped, tax), keep), currencyScale(target.currency));
      const measured = byProceeds ? proceeds : snapped;
      result.resolved[territory] = {
        currency: target.currency,
        amount: snapped,
        tax,
        proceeds,
        proceedsEstimated: true,
        ...(byProceeds ? { measure: 'proceeds' as const } : {}),
        target: amount,
        deviation: subtractDecimal(measured, amount),
        deviationRatio: deviationRatio(amount, measured),
      };
    }
    return result;
  }

  /**
   * Price edits: one read and one PATCH for the whole batch. Each region
   * removal: a read and a PATCH. Plus one price conversion when the plan
   * recorded no regions version.
   */
  requestsNeeded(ops: BasePriceOp[]): number {
    const sets = ops.some((op) => op.kind === 'setPrice') ? 2 : 0;
    const version = this.liveRegionsRead ? 0 : 1;
    return sets + 2 * ops.filter((op) => op.kind === 'removePrice').length + version;
  }

  /**
   * The regions version a batch sends: the plan's (reviewed), else Play's
   * current one; plus Play's live region currencies, so the write helpers
   * check them without another request.
   */
  private async baseRegionsVersion(ops: BasePriceOp[]): Promise<{ regionsVersion?: string; liveRegions: LiveRegions }> {
    const liveRegions = await this.liveRegions();
    const recorded = ops.find((op) => op.options?.regionsVersion)?.options?.regionsVersion;
    const regionsVersion = recorded ?? liveRegions.version;
    return { ...(regionsVersion ? { regionsVersion } : {}), liveRegions };
  }

  batchKey(op: BasePriceOp): string {
    return productKey(op.target.product);
  }

  /**
   * What each op expects to find, for the write helpers' own fresh read just
   * before the PATCH: a price changed since the executor read it refuses the
   * write (PRICE_CHANGED, nothing sent) instead of overwriting it.
   */
  private expectedPrices(ops: BasePriceOp[]): Record<string, Money | null> {
    return Object.fromEntries(ops.map((op) => [op.target.territory, op.before ? toMoney(op.before.currency, op.before.amount) : null]));
  }

  /** All ops of one product: price edits in one PATCH, then any region removals one by one. */
  async applyMany(ops: BasePriceOp[], _contexts: ApplyContext[]): Promise<Array<{ response?: OpResponse; error?: unknown }>> {
    const outcomes: Array<{ response?: OpResponse; error?: unknown }> = ops.map(() => ({}));
    const product = ops[0].target.product;
    if (product.platform !== 'google') throw new ApiError('Not a Google Play product', { status: 400, platform: 'google', retryable: false });
    if (ops.some((op) => productKey(op.target.product) !== productKey(product))) {
      throw new ApiError('applyMany needs ops for a single product', { status: 400, platform: 'google', retryable: false });
    }

    const sets = ops.map((op, i) => ({ op, i })).filter(({ op }) => op.kind === 'setPrice');
    for (const { op, i } of ops.map((op, i) => ({ op, i }))) {
      if (op.kind !== 'setPrice' && op.kind !== 'removePrice') {
        outcomes[i] = { error: new ApiError(`${op.kind} is not supported on Google Play`, { status: 422, code: 'UNSUPPORTED_OPERATION', platform: 'google', retryable: false }) };
      }
    }

    if (sets.length > 0) {
      try {
        if (product.type === 'subscription') {
          const version = await this.baseRegionsVersion(ops);
          const configs: RegionalBasePlanConfig[] = sets.map(({ op }) => ({
            regionCode: op.target.territory,
            price: toMoney(op.after!.currency, op.after!.amount),
          } as RegionalBasePlanConfig));
          await updateBasePlanPrices(this.tokens, this.packageName, product.productId, product.basePlanId, configs, this.ctx, {
            ...version,
            expected: this.expectedPrices(sets.map(({ op }) => op)),
          });
        } else {
          const prices: Record<string, Money> = {};
          for (const { op } of sets) prices[op.target.territory] = toMoney(op.after!.currency, op.after!.amount);
          await updateInAppProductPrices(this.tokens, this.packageName, product.productId, prices, undefined, this.ctx, {
            liveRegions: await this.liveRegions(),
            expected: this.expectedPrices(sets.map(({ op }) => op)),
          });
        }
        for (const { i } of sets) outcomes[i] = { response: { patchedRegions: sets.length } };
      } catch (error) {
        for (const { i } of sets) outcomes[i] = { error };
      }
    }

    for (const { op, i } of ops.map((op, i) => ({ op, i })).filter(({ op }) => op.kind === 'removePrice')) {
      try {
        const expected = this.expectedPrices([op]);
        if (product.type === 'subscription') {
          await deleteBasePlanRegionPrice(this.tokens, this.packageName, product.productId, product.basePlanId, op.target.territory, this.ctx, {
            ...(await this.baseRegionsVersion([op])),
            expected,
          });
        } else {
          await deleteRegionPrice(this.tokens, this.packageName, product.productId, op.target.territory, this.ctx, { liveRegions: await this.liveRegions(), expected });
        }
        outcomes[i] = { response: { removedRegion: op.target.territory } };
      } catch (error) {
        outcomes[i] = { error };
      }
    }
    return outcomes;
  }

  async apply(op: BasePriceOp, context: ApplyContext): Promise<OpResponse> {
    const [outcome] = await this.applyMany([op], [context]);
    if (outcome.error !== undefined) throw outcome.error;
    return outcome.response ?? {};
  }

  inverse(op: BasePriceOp) {
    return invertOp(op);
  }

  // -------------------------------------------------------------------------
  // Offers (reads)

  private identity(product: ProductRef): PlayOfferIdentity {
    return { packageName: this.packageName, ...basePlanRef(product) };
  }

  /** Every offer of a base plan, each read strictly (problems instead of guesses) */
  async fetchOffers(product: ProductRef): Promise<StoreOffer[]> {
    if (product.platform === 'google' && product.type === 'inapp') return this.fetchOneTimeOffers(product);
    const { productId, basePlanId } = basePlanRef(product);
    const raw = await listSubscriptionOffers(this.tokens, this.packageName, productId, basePlanId, this.ctx);
    return raw.map((r) => parsePlayOffer(r, { productId, basePlanId }));
  }

  /**
   * The purchase option a one-time product's offers extend: the product's
   * first one, as for price edits (another purchase option is refused). The
   * read also proves the product is in this package (a 404 otherwise).
   * Read once per product.
   */
  async oneTimePurchaseOption(product: ProductRef): Promise<string> {
    if (product.platform !== 'google' || product.type !== 'inapp') throw unsupported('Not a Google Play one-time product');
    let option = this.purchaseOptions.get(product.productId);
    if (!option) {
      const raw = await getInAppProductRaw(this.tokens, this.packageName, product.productId, this.ctx);
      if (raw.packageName && raw.packageName !== this.packageName) throw appMismatch(`One-time product ${product.productId} belongs to ${raw.packageName}, not ${this.packageName}`);
      option = raw.purchaseOptions?.[0]?.purchaseOptionId;
      if (!option) throw notFound(`One-time product ${product.productId} has no purchase option`);
      this.purchaseOptions.set(product.productId, option);
    }
    if (product.purchaseOptionId && product.purchaseOptionId !== option) {
      throw unsupported(`Only the first purchase option (${option}) of ${product.productId} is supported; ${product.purchaseOptionId} isn't`);
    }
    return option;
  }

  private oneTimeIdentity(product: ProductRef, purchaseOptionId: string): OneTimeOfferIdentity {
    if (product.platform !== 'google' || product.type !== 'inapp') throw unsupported('Not a Google Play one-time product');
    return { packageName: this.packageName, productId: product.productId, purchaseOptionId };
  }

  /** Every offer of a one-time product's (first) purchase option, each read strictly */
  async fetchOneTimeOffers(product: ProductRef): Promise<StoreOffer[]> {
    const purchaseOptionId = await this.oneTimePurchaseOption(product);
    const { productId } = this.oneTimeIdentity(product, purchaseOptionId);
    const raw = await listOneTimeProductOffers(this.tokens, this.packageName, productId, purchaseOptionId, this.ctx);
    return raw.map((r) => parseOneTimeProductOffer(r, { productId, purchaseOptionId }));
  }

  /** Every offer of a subscription, across its base plans (offers list with basePlanId "-") */
  async fetchSubscriptionOffers(productId: string): Promise<StoreOffer[]> {
    const raw = await listSubscriptionOffers(this.tokens, this.packageName, productId, '-', this.ctx);
    return raw.map((r) => parsePlayOffer(r, { productId }));
  }

  private async readBasePlan(product: ProductRef): Promise<{ subscription: Subscription; basePlan: BasePlan }> {
    const { productId, basePlanId } = basePlanRef(product);
    const subscription = await getSubscription(this.tokens, this.packageName, productId, this.ctx);
    const basePlan = subscription?.basePlans?.find((bp) => bp.basePlanId === basePlanId);
    if (!subscription || !basePlan) throw notFound(`Base plan ${productId}/${basePlanId} not found`);
    return { subscription, basePlan };
  }

  /** The base plan's billing period (ISO 8601). Only auto-renewing base plans can have offers. */
  async fetchBillingPeriod(product: ProductRef): Promise<string> {
    const { basePlan } = await this.readBasePlan(product);
    return billingPeriodOf(product, basePlan);
  }

  /**
   * Google Play's own conversion out of US dollars, for a strategy currency
   * without an exchange rate: the rates of the live-regions price conversion
   * (read-only, shared with the regions version read), with its tax factors.
   */
  async fetchStoreExchangeRates(): Promise<StoreExchangeRates | undefined> {
    const { usdRates, taxFactors } = await this.liveRegions();
    // The same conversion's tax per region: the local-tax adjustment's factors (PRI-265)
    return usdRates || taxFactors ? { store: 'google-play', regions: usdRates ?? {}, ...(taxFactors ? { taxFactors } : {}) } : undefined;
  }

  /**
   * The regionsVersion.version to send with offer creates and patches. Play's
   * subscription resource has no regionsVersion field (discovery document),
   * so it is read from a price conversion's regionVersion (one read-only
   * request, once per adapter). Undefined when Play doesn't report one.
   */
  async fetchRegionsVersion(): Promise<string | undefined> {
    return (await this.liveRegions()).version;
  }

  /** Play's current regions version and each region's billing currency (one price conversion, once per adapter) */
  async liveRegions(): Promise<LiveRegions> {
    this.liveRegionsRead ??= fetchLiveRegions(this.tokens, this.packageName, this.ctx);
    try {
      return await this.liveRegionsRead;
    } catch (error) {
      this.liveRegionsRead = undefined;
      throw error;
    }
  }

  /** Play's own prices for exact targets (convertRegionPrices), as a plan's `snapped` input */
  private async snap(product: ProductRef, targets: Record<string, { currency: string; amount: string }>): Promise<PlayRuleSnaps[string]> {
    if (Object.keys(targets).length === 0) return { resolved: {}, unresolved: {} };
    const result = await this.resolvePricePoints(product, targets);
    return {
      resolved: Object.fromEntries(Object.entries(result.resolved).map(([r, p]) => [r, { currency: p.currency, amount: p.amount }])),
      unresolved: result.unresolved,
    };
  }

  // -------------------------------------------------------------------------
  // Offer plans (reads only)

  /**
   * Plan Play offers from specs: for each base plan, its ownership, billing
   * period, base prices and offers are read once; percent-of-current targets
   * are priced with Play's conversion; the regions version comes from the
   * spec or from Play. Then every offer is planned (create, change, activate,
   * leave alone or refuse) into one ChangeSet. Reads only.
   */
  async planOffers(input: { app: AppRef; offers: OfferSpec[]; inAppOffers?: InAppOfferSpec[]; deviationThreshold?: string; id?: string; createdAt?: string; description?: string }): Promise<OfferPlan> {
    this.verifyApp(input.app);
    const cache = new Map<string, { billingPeriod: string; base: ProductPriceState; offers: StoreOffer[] }>();
    const inputs: PlayOfferPlanInput[] = [];
    const conversionRates = await this.conversionRates();
    // Strategy pricing: PPP staleness at the plan's own date; Play's own conversion for currencies no offline rate covers
    // (read with the live regions, no extra request)
    const now = input.createdAt ? new Date(input.createdAt) : new Date();
    const storeRates = input.offers.some((o) => o.pricing.type === 'strategy') ? await this.fetchStoreExchangeRates() : undefined;
    for (const spec of input.offers) {
      const product = spec.productRef;
      const key = productKey(product);
      let data = cache.get(key);
      if (!data) {
        await this.verifyProduct(product);
        data = { billingPeriod: await this.fetchBillingPeriod(product), base: await this.fetchState(product), offers: await this.fetchOffers(product) };
        cache.set(key, data);
      }
      let snapped: PlayOfferPlanInput['snapped'];
      const strategy = spec.pricing.type === 'strategy';
      if (spec.pricing.type === 'percentOfCurrent' || strategy) {
        const targets = playPercentTargets({
          pricing: spec.pricing as PlayPhasePricing,
          phase: playSpecPhase(spec),
          billingPeriod: data.billingPeriod,
          base: data.base,
          territories: spec.territories,
          conversionRates,
          ...(strategy ? { now, ...(storeRates ? { storeRates } : {}) } : {}),
        });
        snapped = await this.snap(product, targets);
      }
      // fetchState already read Play's live regions (version and currencies): no extra request
      const currentRegionsVersion = await this.fetchRegionsVersion();
      const regionsVersion = spec.play?.regionsVersion ?? currentRegionsVersion;
      inputs.push({
        spec,
        billingPeriod: data.billingPeriod,
        base: data.base,
        existing: data.offers,
        ...(snapped ? { snapped } : {}),
        conversionRates,
        ...(strategy ? { now, ...(storeRates ? { storeRates } : {}) } : {}),
        ...(regionsVersion ? { regionsVersion } : {}),
        ...(currentRegionsVersion ? { currentRegionsVersion } : {}),
        ...(input.deviationThreshold ? { deviationThreshold: input.deviationThreshold } : {}),
      });
    }
    const plan = planPlayOfferChanges({
      app: input.app,
      inputs,
      ...(input.id ? { id: input.id } : {}),
      ...(input.createdAt ? { createdAt: input.createdAt } : {}),
      ...(input.description ? { description: input.description } : {}),
    });
    if (!input.inAppOffers?.length) return plan;
    return withInAppOffers(plan, await this.planOneTimeOffers(input.inAppOffers, conversionRates, input.createdAt));
  }

  /** Plan activating, deactivating or deleting one offer of a one-time product (reads only) */
  async planInAppOfferLifecycle(input: { app: AppRef; productId: string; key: string; action: 'activate' | 'deactivate' | 'delete'; createdAt?: string }): Promise<OfferPlan> {
    this.verifyApp(input.app);
    const purchaseOptionId = await this.oneTimePurchaseOption({ platform: 'google', type: 'inapp', productId: input.productId });
    const product: ProductRef = { platform: 'google', type: 'inapp', productId: input.productId, purchaseOptionId };
    const existing = await this.fetchOneTimeOffers(product);
    const regionsVersion = input.action === 'delete' ? await this.fetchRegionsVersion() : undefined;
    return planInAppOfferLifecycle(
      { app: input.app, product, kind: PLAY_ONE_TIME_OFFER_KIND, key: input.key, action: input.action, existing, ...(regionsVersion ? { regionsVersion } : {}), ...(input.createdAt ? { createdAt: input.createdAt } : {}) },
      (createdAt) => planPlayOfferChanges({ app: input.app, inputs: [], ...(createdAt ? { createdAt } : {}) })
    );
  }

  /** Read what the in-app offers of an offer plan spec need (product prices, offers, regions version) and plan them */
  private async planOneTimeOffers(specs: InAppOfferSpec[], conversionRates: ConversionRates[], createdAt?: string): Promise<InAppOfferPlanPart> {
    const cache = new Map<string, { product: ProductRef; base: ProductPriceState; offers: StoreOffer[] }>();
    const inputs: InAppOfferPlanInput[] = [];
    const currentRegionsVersion = await this.fetchRegionsVersion();
    const now = createdAt ? new Date(createdAt) : new Date();
    // Strategy pricing: Play's own conversion for currencies the offline tables lack (read with the live regions: no extra request)
    const storeRates = specs.some((s) => s.pricing.type === 'strategy') ? await this.fetchStoreExchangeRates() : undefined;
    for (const spec of specs) {
      if (spec.kind !== PLAY_ONE_TIME_OFFER_KIND) throw unsupported(`${spec.kind} offers belong to an App Store app`);
      let data = cache.get(spec.product);
      if (!data) {
        const purchaseOptionId = await this.oneTimePurchaseOption({ platform: 'google', type: 'inapp', productId: spec.product });
        const product: ProductRef = { platform: 'google', type: 'inapp', productId: spec.product, purchaseOptionId };
        data = { product, base: await this.fetchState({ platform: 'google', type: 'inapp', productId: spec.product }), offers: await this.fetchOneTimeOffers(product) };
        cache.set(spec.product, data);
      }
      const regionsVersion = spec.play?.regionsVersion ?? currentRegionsVersion;
      inputs.push({ spec, product: data.product, base: data.base, existing: data.offers, conversionRates, now, ...(storeRates ? { storeRates } : {}), ...(regionsVersion ? { regionsVersion } : {}) });
    }
    return planInAppOfferChanges(inputs, createdAt ? { now: createdAt } : {});
  }

  /**
   * Rates for a region Play moved to a new billing currency, offline first as
   * for strategies (PRI-197): the built-in fallback rates, then Play's own
   * conversion (read with the live regions: no extra request)
   */
  private async conversionRates(): Promise<ConversionRates[]> {
    const store = await this.fetchStoreExchangeRates();
    return [BUILT_IN_CONVERSION_RATES, ...(store ? [storeConversionRates(store)] : [])];
  }

  /**
   * Plan an edit of one existing Play offer (planPlayOfferEdit): the base
   * plan's ownership, billing period, base prices and offers are read, and
   * percent-of-current phases are priced with Play's conversion. Reads only.
   */
  async planOfferEdit(input: { app: AppRef; product: ProductRef; edit: PlayOfferEdit; createdAt?: string; id?: string }): Promise<OfferPlan> {
    this.verifyApp(input.app);
    await this.verifyProduct(input.product);
    const billingPeriod = await this.fetchBillingPeriod(input.product);
    const base = await this.fetchState(input.product);
    const existing = await this.fetchOffers(input.product);
    const conversionRates = await this.conversionRates();
    // Strategy phases: the plan's createdAt fixes the PPP staleness check; Play's conversion covers currencies the offline tables lack
    const createdAt = input.createdAt ?? new Date().toISOString();
    const strategy = playOfferEditUsesStrategy(input.edit);
    const storeRates = strategy ? await this.fetchStoreExchangeRates() : undefined;
    const offer = existing.find((o) => o.kind === 'play.offer' && o.key === input.edit.key)?.play?.offer;
    const snapped: Array<PlayOfferPlanInput['snapped'] | undefined> = [];
    if (offer) {
      const targets = playOfferEditTargets(offer, input.edit, billingPeriod, base, conversionRates, { now: new Date(createdAt), ...(storeRates ? { storeRates } : {}) });
      for (const t of targets) snapped.push(t ? await this.snap(input.product, t) : undefined);
    }
    // fetchState already read Play's live regions (version and currencies): no extra request
    const regionsVersion = await this.fetchRegionsVersion();
    return planPlayOfferEdit({
      app: input.app,
      product: input.product,
      billingPeriod,
      base,
      existing,
      edit: input.edit,
      snapped,
      conversionRates,
      ...(storeRates ? { storeRates } : {}),
      ...(regionsVersion ? { regionsVersion } : {}),
      createdAt,
      ...(input.id ? { id: input.id } : {}),
    });
  }

  /** Plan activating, deactivating or deleting one existing Play offer. Reads only. */
  async planOfferLifecycle(input: {
    app: AppRef;
    product: ProductRef;
    key: string;
    action: 'activate' | 'deactivate' | 'delete' | 'schedule';
    startTime?: string | null;
    endTime?: string | null;
    createdAt?: string;
    id?: string;
  }): Promise<OfferPlan> {
    this.verifyApp(input.app);
    await this.verifyProduct(input.product);
    const existing = await this.fetchOffers(input.product);
    const regionsVersion = input.action === 'delete' || input.action === 'schedule' ? await this.fetchRegionsVersion() : undefined;
    return planPlayOfferLifecycle({ ...input, existing, ...(regionsVersion ? { regionsVersion } : {}) });
  }

  // -------------------------------------------------------------------------
  // Sync from a rules file (reads only)

  /**
   * What sync needs for each base plan a rules file names with a
   * syncWithBase rule, each read once: ownership, billing period, base prices
   * (or the state a base plan was made against, from `states`) and the base
   * plan's offers. Reads only.
   */
  async readRuleProducts(rules: OfferRules, options: { states?: ProductPriceState[] } = {}): Promise<PlayRuleProduct[]> {
    this.verifyApp(rules.app);
    const active = rules.offers.filter((r) => r.syncWithBase);
    const out: PlayRuleProduct[] = [];
    for (const product of ruleProducts({ offers: active })) {
      await this.verifyProduct(product);
      const billingPeriod = await this.fetchBillingPeriod(product);
      const base = options.states?.find((s) => productKey(s.product) === productKey(product)) ?? (await this.fetchState(product));
      out.push({ product, billingPeriod, base, offers: await this.fetchOffers(product) });
    }
    return out;
  }

  private async snapRules(targets: ReturnType<typeof playRuleTargets>): Promise<PlayRuleSnaps> {
    const snaps: PlayRuleSnaps = {};
    for (const t of targets) snaps[playRuleKey(t.rule)] = await this.snap(t.rule.product, t.targets);
    return snaps;
  }

  /**
   * Plan keeping the rules file's syncWithBase Play offers in step: against
   * the target prices of `base` (a base-price plan, whose ops come first), or
   * today's prices. Percent-of-current offers are re-priced with Play's
   * conversion (about one request per region); relative discounts follow the
   * base price by themselves. Reads only.
   */
  async planOfferSync(input: { rules: OfferRules; base?: ChangeSet; states?: ProductPriceState[]; id?: string; createdAt?: string; description?: string }): Promise<OfferSyncPlan> {
    const products = await this.readRuleProducts(input.rules, input.states ? { states: input.states } : {});
    const projected = projectedPlayBases(products, input.base);
    const conversionRates = await this.conversionRates();
    const createdAt = input.createdAt ?? new Date().toISOString();
    const snaps = await this.snapRules(playRuleTargets(input.rules.offers, products, projected, conversionRates, new Date(createdAt)));
    const needsPatch = input.rules.offers.some((r) => r.syncWithBase && products.some((p) => productKey(p.product) === productKey(r.product) && findPlayRuleOffer(r, p.offers).length === 1));
    const regionsVersion = needsPatch ? await this.fetchRegionsVersion() : undefined;
    if (needsPatch && !regionsVersion) {
      throw new ApiError("Play reported no regions version, which offer patches need; nothing was planned", { status: 422, code: 'NO_REGIONS_VERSION', platform: 'google', retryable: false });
    }
    return planPlayOfferSync({
      app: input.rules.app,
      rules: input.rules.offers,
      products,
      snaps,
      conversionRates,
      ...(regionsVersion ? { regionsVersion } : {}),
      ...(input.base ? { base: input.base } : {}),
      ...(input.id ? { id: input.id } : {}),
      createdAt,
      ...(input.description ? { description: input.description } : {}),
    });
  }

  // -------------------------------------------------------------------------
  // Offer writes (called by the executor after it has checked the offer's state)

  /**
   * Most requests an offer op can send: a create is the POST, a re-read if
   * Play answers 409 (it may already exist), and the activation.
   */
  offerRequestsNeeded(op: AnyOfferOp, context: OfferApplyContext): number {
    if (isInAppOfferOp(op)) {
      const live = this.liveRegionsRead ? 0 : 1;
      if (op.kind === 'updateOffer') return 1 + live;
      if (op.kind !== 'createOffer') return 1;
      if (context.pending?.includes('activate')) return 1;
      // the read just before the create, the create, the activation
      return (op.after && 'state' in op.after && op.after.state === 'ACTIVE' ? 3 : 2) + live;
    }
    if (!isPlayOfferOp(op)) return 1;
    // Creates and patches check region currencies against Play's live ones first (one read, once per adapter)
    const live = this.liveRegionsRead ? 0 : 1;
    if (op.kind === 'updateOffer' || op.kind === 'updateOfferPrices') return 1 + live;
    if (op.kind !== 'createOffer') return 1;
    if (context.pending?.includes('activate')) return 1;
    return (op.after?.state === 'ACTIVE' ? 3 : 2) + live;
  }

  async applyOffer(op: AnyOfferOp, context: OfferApplyContext): Promise<OpResponse> {
    if (isInAppOfferOp(op)) {
      if (op.target.offer.kind !== 'play.oneTimeOffer') throw unsupported('The Play adapter applies Google Play offer ops only');
      return this.applyOneTimeOfferChecked(op, context);
    }
    if (!isPlayOfferOp(op)) throw unsupported('The Play adapter applies Google Play offer ops only');
    // A patch of the start or end time alone sends no phases or regions (updateMask names only the times)
    const sendsRegions =
      ((op.kind === 'updateOffer' || op.kind === 'updateOfferPrices') && changedPlayOfferFields(op.before!, op.after!).some((f) => f !== 'startTime' && f !== 'endTime')) ||
      (op.kind === 'createOffer' && !context.pending?.includes('activate'));
    const oldCurrencyRegions = sendsRegions ? await this.assertOfferCurrencies(op) : undefined;
    // Recorded for undo: an update's regions whose earlier price Play would refuse now (old currency)
    const currencyRecord = oldCurrencyRegions && (op.kind === 'updateOffer' || op.kind === 'updateOfferPrices') ? { oldCurrencyRegions } : undefined;
    // Prices the plan decided outside Google Play's published range (a plan from before the check, or edited): sent as planned, noted
    const priceRangeWarnings = sendsRegions ? offerPriceRangeWarnings(op) : [];
    const record =
      currencyRecord || priceRangeWarnings.length > 0 ? { ...currencyRecord, ...(priceRangeWarnings.length > 0 ? { priceRangeWarnings } : {}) } : undefined;
    try {
      const response = await this.applyPlayOffer(op, context);
      return record ? { ...response, ...record, ...(priceRangeWarnings.length > 0 ? { warning: priceRangeWarnings.join('; ') } : {}) } : response;
    } catch (error) {
      if (record && error && typeof error === 'object') {
        const partial = (error as { partialResponse?: Record<string, unknown> }).partialResponse;
        Object.assign(error, { partialResponse: { ...partial, ...record } });
      }
      // Google's raw "Invalid currency for region code AR ..." or out-of-range price refusal names the region instead, keeping what was
      // sent and the client's attempt count (toOpError reads attempts one cause deep: a retried write is never "refused")
      const explained = explainPlayPriceRefusal(error);
      if (explained !== error) {
        const { partialResponse, attempts } = (error ?? {}) as { partialResponse?: unknown; attempts?: unknown };
        if (partialResponse) Object.assign(explained as object, { partialResponse });
        if (typeof attempts === 'number') Object.assign(explained as object, { attempts });
      }
      throw explainPlayOfferRefusal(explained, op);
    }
  }

  /**
   * Refuse, before sending, an offer create or patch that would send a region
   * in a currency Play no longer bills it in at the regions version sent
   * (Play would refuse the whole offer). Checked only when the op sends Play's
   * current regions version: the live currencies are for that version.
   * Returns the regions whose `before` price or amount off is in a currency
   * Play no longer bills them in (an undo can't send it back), or undefined
   * when it wasn't checked.
   */
  private async assertOfferCurrencies(op: PlayOfferOp): Promise<string[] | undefined> {
    const after = op.after;
    if (!after) return undefined;
    const live = await this.liveRegions();
    if (!live.version || op.regionsVersion !== live.version) return undefined;
    const pricedRegions = (state: PlayOfferState) =>
      state.phases.flatMap((phase) =>
        Object.entries(phase.regions).flatMap(([regionCode, config]) =>
          config.type === 'price' || config.type === 'absoluteDiscount' ? [{ regionCode, price: toMoney(config.currency, config.amount) }] : []
        )
      );
    const configs = pricedRegions(after);
    const changed = new Set(op.before ? changedPlayRegions(op.before, after) : Object.keys(after.regions));
    try {
      assertRegionCurrencies(configs, live, changed);
    } catch (error) {
      if (!(error instanceof ApiError)) throw error;
      throw new ApiError(`The Play offer "${op.target.offer.key}" was not sent. ${error.message}`, {
        status: error.status,
        ...(error.code !== undefined ? { code: error.code } : {}),
        platform: 'google',
        retryable: false,
        details: error.details,
      });
    }
    return op.before ? [...new Set(regionCurrencyMismatches(pricedRegions(op.before), live).map((m) => m.region))].sort() : [];
  }

  /**
   * A one-time product offer write: the region currency check (creates and
   * updates that send regions, at Play's current regions version), then the
   * write, with Google's refusals explained.
   */
  private async applyOneTimeOfferChecked(op: InAppOfferOp, context: OfferApplyContext): Promise<OpResponse> {
    const sendsRegions =
      (op.kind === 'updateOffer' && changedPlayOneTimeOfferFields(op.before as PlayOneTimeOfferState, op.after as PlayOneTimeOfferState).includes('regionalPricingAndAvailabilityConfigs')) ||
      (op.kind === 'createOffer' && !context.pending?.includes('activate'));
    const oldCurrencyRegions = sendsRegions ? await this.assertOneTimeOfferCurrencies(op) : undefined;
    const record = oldCurrencyRegions && op.kind === 'updateOffer' ? { oldCurrencyRegions } : undefined;
    try {
      const response = await this.applyOneTimeOffer(op, context);
      return record ? { ...response, ...record } : response;
    } catch (error) {
      if (record && error && typeof error === 'object') {
        const partial = (error as { partialResponse?: Record<string, unknown> }).partialResponse;
        Object.assign(error, { partialResponse: { ...partial, ...record } });
      }
      const explained = explainPlayPriceRefusal(error);
      if (explained !== error) {
        const { partialResponse, attempts } = (error ?? {}) as { partialResponse?: unknown; attempts?: unknown };
        if (partialResponse) Object.assign(explained as object, { partialResponse });
        if (typeof attempts === 'number') Object.assign(explained as object, { attempts });
      }
      throw explainPlayOfferRefusal(explained, op);
    }
  }

  /**
   * Refuse, before sending, a one-time product offer that would send an
   * amount off in a currency Play no longer bills the region in (checked
   * only at Play's current regions version). Returns the regions whose
   * `before` amount off is in an old currency, or undefined when not checked.
   */
  private async assertOneTimeOfferCurrencies(op: InAppOfferOp): Promise<string[] | undefined> {
    const after = op.after as PlayOneTimeOfferState | null;
    if (!after) return undefined;
    const live = await this.liveRegions();
    if (!live.version || op.regionsVersion !== live.version) return undefined;
    const priced = (state: PlayOneTimeOfferState) =>
      Object.entries(state.regions).flatMap(([regionCode, config]) => (config.price.type === 'absoluteDiscount' ? [{ regionCode, price: toMoney(config.price.currency, config.price.amount) }] : []));
    const before = op.before as PlayOneTimeOfferState | null;
    const changed = new Set(before ? changedInAppOfferRegions(before, after) : Object.keys(after.regions));
    try {
      assertRegionCurrencies(priced(after), live, changed);
    } catch (error) {
      if (!(error instanceof ApiError)) throw error;
      throw new ApiError(`The Play offer "${op.target.offer.key}" was not sent. ${error.message}`, {
        status: error.status,
        ...(error.code !== undefined ? { code: error.code } : {}),
        platform: 'google',
        retryable: false,
        details: error.details,
      });
    }
    return before ? [...new Set(regionCurrencyMismatches(priced(before), live).map((m) => m.region))].sort() : [];
  }

  private async applyOneTimeOffer(op: InAppOfferOp, context: OfferApplyContext): Promise<OpResponse> {
    const product = op.target.product;
    const purchaseOptionId = product.platform === 'google' && product.type === 'inapp' ? product.purchaseOptionId : undefined;
    if (!purchaseOptionId) throw unsupported('A Play one-time product offer op names its purchase option (product.purchaseOptionId)');
    // The op's own purchase option must be the product's first one (refused before sending otherwise)
    await this.oneTimePurchaseOption(product);
    const id = this.oneTimeIdentity(product, purchaseOptionId);
    const offerId = op.target.offer.key;
    switch (op.kind) {
      case 'createOffer': {
        // Run log fields as for subscription offers: createSent, created, activationSent, activated
        const after = op.after as PlayOneTimeOfferState;
        let record: Record<string, unknown> = context.pending?.includes('activate') ? { created: true } : {};
        if (!context.pending?.includes('activate')) {
          // batchUpdate with allowMissing is an upsert: it would overwrite an offer with this ID made since the
          // executor's read. Read again just before sending: only an absent offer is created; a matching DRAFT
          // (an earlier attempt took effect) goes on to activation; anything else is refused, nothing sent.
          const raw = await listOneTimeProductOffers(this.tokens, this.packageName, id.productId, purchaseOptionId, this.ctx);
          const now = classifyInAppOfferOp(op, raw.map((r) => parseOneTimeProductOffer(r, { productId: id.productId, purchaseOptionId })));
          if (now.kind === 'drifted') throw new ApiError(now.message, { status: 409, code: 'STATE_CHANGED', platform: 'google', retryable: false });
          if (now.kind === 'atTarget') return { created: true, alreadyThere: true, regions: Object.keys(after.regions).length };
          if (now.observed) record = { created: true };
        }
        if (!context.pending?.includes('activate') && !record.created) {
          try {
            await upsertOneTimeProductOffer(this.tokens, id, oneTimeOfferResource(id, after), op.regionsVersion!, { create: true }, this.ctx);
            record = { createSent: true, created: true };
          } catch (error) {
            // Whatever the status, the create may have applied: the next read (or a resume) decides
            Object.assign(error as object, { partialResponse: { createSent: true, activationSent: false } });
            throw error;
          }
        }
        if (after.state === 'ACTIVE') {
          try {
            await setOneTimeProductOfferActive(this.tokens, id, offerId, true, this.ctx);
          } catch (error) {
            const status = getErrorStatus(error);
            const activated = status !== undefined && status < 500 ? false : 'unknown';
            Object.assign(error as object, { partialResponse: { ...record, activationSent: true, activated } });
            throw error;
          }
          return { ...record, activationSent: true, activated: true, regions: Object.keys(after.regions).length };
        }
        return { ...record, regions: Object.keys(after.regions).length };
      }
      case 'updateOffer': {
        const before = op.before as PlayOneTimeOfferState;
        const after = op.after as PlayOneTimeOfferState;
        const fields = changedPlayOneTimeOfferFields(before, after);
        await upsertOneTimeProductOffer(this.tokens, id, oneTimeOfferResource(id, after), op.regionsVersion!, { create: false, updateMask: fields }, this.ctx);
        return { updateMask: fields.join(','), regions: changedInAppOfferRegions(before, after).length };
      }
      case 'activateOffer':
      case 'deactivateOffer':
        await setOneTimeProductOfferActive(this.tokens, id, offerId, op.kind === 'activateOffer', this.ctx);
        return { state: (op.after as PlayOneTimeOfferState).state };
      case 'deleteOffer':
        try {
          await deleteOneTimeProductOffer(this.tokens, id, offerId, this.ctx);
        } catch (error) {
          if (getErrorStatus(error) === 404) return { deleted: offerId, alreadyGone: true };
          throw error;
        }
        return { deleted: offerId };
    }
  }

  private async applyPlayOffer(op: PlayOfferOp, context: OfferApplyContext): Promise<OpResponse> {
    const id = this.identity(op.target.product);
    const offerId = op.target.offer.key;
    switch (op.kind) {
      case 'createOffer': {
        // What the run log records, so a resume and an undo know what may exist:
        //   createSent      the create POST went out (it may have taken effect whatever the answer)
        //   created         true once Play confirmed the offer exists
        //   activationSent  the activate POST went out
        //   activated       true / false (Play refused it) / 'unknown' (no answer)
        const after = op.after!;
        let record: Record<string, unknown> = context.pending?.includes('activate') ? { created: true } : {};
        if (!context.pending?.includes('activate')) {
          try {
            await createSubscriptionOffer(this.tokens, id, playOfferResource(id, after), op.regionsVersion!, this.ctx);
            record = { createSent: true, created: true };
          } catch (error) {
            // Creates retry 429 only, so a 409 means the offer existed before this request (an earlier
            // attempt took effect, or someone else made it). Use it only if it is exactly what this create
            // leaves: a fully readable DRAFT with the planned content. Anything else (an INACTIVE or ACTIVE
            // offer, unreadable parts) is a real conflict and is never activated.
            if (getErrorStatus(error) === 409) {
              const existing = await getSubscriptionOffer(this.tokens, id, offerId, this.ctx).catch(() => null);
              const read = existing ? parsePlayOffer(existing, id) : undefined;
              if (read?.play && storeOfferProblems(read).length === 0 && playOfferStateMatches(read.play.offer, { ...after, state: 'DRAFT' })) {
                record = { createSent: true, created: true, foundAfterConflict: true };
              }
            }
            if (!record.created) {
              // Whatever the status, the create may have applied: the next read (or a resume) decides
              Object.assign(error as object, { partialResponse: { createSent: true, activationSent: false } });
              throw error;
            }
          }
        }
        if (after.state === 'ACTIVE') {
          try {
            await setSubscriptionOfferActive(this.tokens, id, offerId, true, this.ctx);
          } catch (error) {
            // The draft exists. A refusal (4xx) means it is still a draft; no answer means it may be either.
            const status = getErrorStatus(error);
            const activated = status !== undefined && status < 500 ? false : 'unknown';
            Object.assign(error as object, { partialResponse: { ...record, activationSent: true, activated } });
            throw error;
          }
          return { ...record, activationSent: true, activated: true, regions: Object.keys(after.regions).length };
        }
        return { ...record, regions: Object.keys(after.regions).length };
      }
      case 'updateOffer':
      case 'updateOfferPrices': {
        const fields = changedPlayOfferFields(op.before!, op.after!);
        await patchSubscriptionOffer(this.tokens, id, playOfferResource(id, op.after!), fields, op.regionsVersion!, this.ctx);
        return { updateMask: fields.join(','), regions: changedPlayRegions(op.before!, op.after!).length };
      }
      case 'activateOffer':
      case 'deactivateOffer':
        await setSubscriptionOfferActive(this.tokens, id, offerId, op.kind === 'activateOffer', this.ctx);
        return { state: op.after!.state };
      case 'deleteOffer':
        try {
          await deleteSubscriptionOffer(this.tokens, id, offerId, this.ctx);
        } catch (error) {
          // Already gone (e.g. a retried delete whose first attempt took effect)
          if (getErrorStatus(error) === 404) return { deleted: offerId, alreadyGone: true };
          throw error;
        }
        return { deleted: offerId };
    }
  }
}

/**
 * Google Play's published range checked against the phase prices an offer
 * create or patch sends in the regions it changes (fixed prices only: Play
 * works discounted prices out itself, and free phases have none). The plan
 * raises a price below the minimum where it decides it (board decision on
 * PRI-190), so the sent offer is the planned one; a price still outside the
 * range here is sent unchanged and noted. Google's refusal
 * (PRICE_OUT_OF_RANGE) is the backstop.
 */
function offerPriceRangeWarnings(op: PlayOfferOp): string[] {
  const after = op.after;
  if (!after) return [];
  const changed = new Set(op.before ? changedPlayRegions(op.before, after) : Object.keys(after.regions));
  const warnings: string[] = [];
  for (const phase of after.phases) {
    for (const [region, config] of Object.entries(phase.regions)) {
      if (config.type !== 'price' || !changed.has(region)) continue;
      const range = checkPlayPriceRange(region, config.currency, config.amount);
      if (range.status === 'raised') {
        warnings.push(`${region}: ${config.currency} ${config.amount} is below Google Play's minimum of ${range.range.currency} ${range.amount} there; sent unchanged as planned (plan again to raise it)`);
      } else if (range.status === 'aboveMaximum') {
        warnings.push(range.message);
      }
    }
  }
  return [...new Set(warnings)];
}

function billingPeriodOf(product: ProductRef, basePlan: BasePlan): string {
  const period = basePlan.autoRenewingBasePlanType?.billingPeriodDuration;
  const where = product.platform === 'google' && product.type === 'subscription' ? `${product.productId}/${product.basePlanId}` : '';
  if (!basePlan.autoRenewingBasePlanType) {
    throw unsupported(`Base plan ${where} doesn't renew automatically; Google Play allows offers on auto-renewing base plans only`);
  }
  if (!isPlayDuration(period)) {
    throw new ApiError(`Base plan ${where} has an unknown billing period ${JSON.stringify(period ?? null)}`, { status: 422, code: 'UNKNOWN_PERIOD', platform: 'google', retryable: false });
  }
  return period;
}

const PLAY_VERBS: Record<PlayOfferOp['kind'], string> = {
  createOffer: 'create',
  updateOffer: 'change',
  updateOfferPrices: 'change the prices of',
  activateOffer: 'activate',
  deactivateOffer: 'deactivate',
  deleteOffer: 'delete',
};

/** What explainPlayOfferRefusal needs of an op: subscription offer ops and one-time product offer ops alike */
type RefusedPlayOffer = { kind: PlayOfferOp['kind']; target: { offer: { key: string } } };

function playRefusalHint(op: RefusedPlayOffer, status: number | undefined, code?: string): string | undefined {
  // The message already names the regions and what to do
  if (code === REGION_CURRENCY_CHANGED || code === PRICE_OUT_OF_RANGE) return undefined;
  if (status !== 400 && status !== 409 && status !== 412 && status !== 422) return undefined;
  switch (op.kind) {
    case 'createOffer':
      return 'Check the offer ID is unused here (Play never reuses one), every region has a price, prices are at or above the region minimum, and the regions version is current';
    case 'updateOffer':
    case 'updateOfferPrices':
      return 'Play may not allow changing this field on an existing offer; check prices are at or above the region minimum and the regions version is current';
    case 'deleteOffer':
      return 'Google Play deletes only draft offers';
    default:
      return undefined;
  }
}

/**
 * Turn a Play refusal into an error that says which offer write was refused
 * and why, keeping the status and code (a spent budget stays
 * BUDGET_EXCEEDED, so the run stops) and anything written before it.
 */
export function explainPlayOfferRefusal(error: unknown, op: RefusedPlayOffer): unknown {
  if (isBudgetExceeded(error) || !(error instanceof ApiError) || error.code === 'UNSUPPORTED_OPERATION') return error;
  const hint = playRefusalHint(op, error.status, typeof error.code === 'string' ? error.code : undefined);
  const explained = new ApiError(`Google Play refused to ${PLAY_VERBS[op.kind]} the Play offer "${op.target.offer.key}": ${error.message}${hint ? `. ${hint}.` : ''}`, {
    status: error.status,
    ...(error.code !== undefined ? { code: error.code } : {}),
    platform: 'google',
    retryable: error.retryable,
    details: error.details,
    cause: error,
  });
  const partial = (error as { partialResponse?: unknown }).partialResponse;
  if (partial) Object.assign(explained, { partialResponse: partial });
  return explained;
}
