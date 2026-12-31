// AppleAdapter: App Store Connect behind the core's PlatformAdapter interface.
//
// Phase 1 covers subscription base prices (current and scheduled). Phase 2a
// adds subscription offer reads and previews; Phase 2b plans
// and applies offer ops (create, re-price, end, delete). In-app purchase
// prices come later; the adapter refuses them clearly.

import {
  decimalEquals,
  describePrice,
  invertOp,
  normalizeStartDate,
  samePrice,
  isDecimalString,
  normalizeDecimal,
  snapToPricePoints,
  type ApplyContext,
  type BasePriceOp,
  type OpResponse,
  type PlatformAdapter,
  type ProductPriceState,
  type ProductRef,
  type ResolveResult,
  type ResolveTarget,
  type ResolveOptions,
  type TerritoryPriceState,
  appleSubscriptionPeriodToIso,
  assertDerivableOffer,
  deriveOfferPrices,
  type AppleOfferKind,
  type BillingPeriod,
  type Decimal,
  type OfferDerivation,
  type OfferDuration,
  type OfferMode,
  type OfferTerritoryPrice,
  type PercentOfCurrentRule,
  type PriceLadder,
  type StoreOffer,
  offerKindLabel,
  planOfferChanges,
  planOfferLifecycle,
  sameOfferPrice,
  type AppRef,
  type OfferApplyContext,
  type OfferLifecycleInput,
  type OfferOp,
  type AnyOfferOp,
  type OfferState,
  isAppleOfferOp,
  isInAppOfferOp,
  planInAppOfferChanges,
  planInAppOfferLifecycle,
  withInAppOffers,
  type InAppOfferPlanInput,
  type InAppOfferPlanPart,
  type InAppOfferSpec,
  APPLE_IAP_OFFER_CODE_KIND,
  type AppleIapOfferCodeState,
  type InAppOfferOp,
  type OfferPlan,
  type OfferPlanInput,
  type OfferSpec,
  findRuleOffer,
  planOfferSync,
  productKey,
  ruleProducts,
  type ChangeSet,
  type OfferRules,
  failedSendMayHaveTakenEffect,
  type OfferSyncPlan,
  type OfferSyncProduct,
  type ScheduledBasePolicy,
  strategyOfferTargets,
} from '@/lib/pricing';
import { getSubscriptionOffer, listSubscriptionOffers, listSubscriptionOffersOfKind } from '@/lib/apple-connect/offers';
import {
  createIntroductoryOffer,
  createOfferCode,
  createPromotionalOffer,
  createWinBackOffer,
  deleteIntroductoryOffer,
  deletePromotionalOffer,
  deleteWinBackOffer,
  isoToAppleOfferDuration,
  replacePromotionalOfferPrices,
  setIntroductoryOfferEndDate,
  setOfferCodeActive,
  updateWinBackOffer,
  type OfferPriceInput,
} from '@/lib/apple-connect/offer-writes';
import type { StoreExchangeRates } from '@/lib/pricing/store-rates';
import { inAppPurchaseStoreRates, subscriptionStoreRates } from '@/lib/apple-connect/store-rates';
import { AppleApiError } from '@/lib/apple-connect/client';
import { SubscriptionOwnership } from '@/lib/apple-connect/ownership';
import { getSubscriptionById } from '@/lib/apple-connect/subscriptions';
import type { AppleConnection } from '@/lib/apple-connect/types';
import { assertTokenPlatform, type TokenSource } from '@/lib/token-source';
import { deleteSubscriptionPrice, updateSubscriptionPrice } from '@/lib/apple-connect/subscriptions';
import {
  getSubscriptionPricePointEqualizations,
  listSubscriptionPriceEntries,
  listSubscriptionPricePointsByTerritory,
  listInAppPurchasePricePointsByTerritory,
  type SubscriptionPriceEntry,
  type TerritoryPricePoint,
} from '@/lib/apple-connect/price-points';
import { alpha2ToAlpha3, alpha3ToAlpha2 } from '@/lib/apple-connect/territories';
import { getBaseTerritoryForProduct, getInAppPurchase, listInAppPurchasePriceEntries } from '@/lib/apple-connect/products';
import { inAppPurchaseTerritoryStates } from '@/lib/apple-connect/iap-price-state';
import { createInAppPurchaseOfferCode, listInAppPurchaseOfferCodes, setInAppPurchaseOfferCodeActive } from '@/lib/apple-connect/iap-offer-codes';
import { APP_MISMATCH } from '@/lib/apple-connect/ownership';
import { ApiError, getErrorStatus, toApiError } from '@/lib/utils/api-error';
import { isBudgetExceeded, type RequestBudget } from '@/lib/utils/request-budget';

export interface AppleAdapterOptions {
  /** Bearer tokens for App Store Connect */
  tokens: TokenSource;
  /** The app this adapter is for ('' matches no plan or subscription) */
  bundleId: string;
  /** Every request the adapter sends is charged here */
  budget?: RequestBudget;
  /** Clock for telling current from scheduled prices (tests) */
  now?: () => Date;
}

function unsupported(message: string): ApiError {
  return new ApiError(message, { status: 422, code: 'UNSUPPORTED_OPERATION', platform: 'apple', retryable: false });
}

function subscriptionId(product: ProductRef): string {
  if (product.platform !== 'apple' || product.type !== 'subscription') {
    throw unsupported('The Apple adapter handles subscription base prices only (in-app purchases come in a later phase)');
  }
  return product.id;
}

function toAlpha2(territory: string): string | undefined {
  return territory.length === 3 ? alpha3ToAlpha2(territory) ?? undefined : territory;
}

export class AppleAdapter implements PlatformAdapter {
  readonly platform = 'apple' as const;
  private readonly connection: AppleConnection;
  private readonly budget?: RequestBudget;
  private readonly now?: () => Date;
  private readonly ownership: SubscriptionOwnership;

  constructor(options: AppleAdapterOptions) {
    assertTokenPlatform(options.tokens, 'apple');
    this.connection = { tokens: options.tokens, bundleId: options.bundleId };
    this.budget = options.budget;
    this.now = options.now;
    this.ownership = new SubscriptionOwnership(this.connection, this.connection.bundleId, { budget: this.budget });
  }

  /**
   * Throws APP_MISMATCH unless the subscription belongs to the adapter's app
   * (connection.bundleId). API keys reach every app of a team, so a
   * subscription ID from another app would otherwise be written to.
   * Checked once per subscription per adapter.
   */
  async verifyProduct(product: ProductRef): Promise<void> {
    if (product.platform === 'apple' && product.type === 'inapp') return this.verifyInAppPurchase(product);
    await this.ownership.assert(subscriptionId(product));
  }

  private readonly verifiedInApp = new Set<string>();

  /** The ref of one of this app's in-app purchases, by product ID (SKU), found in the app's own list */
  async findInAppPurchase(productId: string): Promise<ProductRef> {
    const iap = await getInAppPurchase(this.connection, productId, this.ctx);
    if (!iap) throw new ApiError(`In-app purchase ${productId} not found in ${this.connection.bundleId}`, { status: 404, code: 'NOT_FOUND', platform: 'apple', retryable: false });
    this.verifiedInApp.add(iap.id);
    return { platform: 'apple', type: 'inapp', id: iap.id, productId: iap.productId };
  }

  /**
   * An in-app purchase belongs to the app when the app's own list finds it
   * by product ID (SKU) with the same resource ID. Checked once per product
   * per adapter.
   */
  private async verifyInAppPurchase(product: { id: string; productId?: string }): Promise<void> {
    if (this.verifiedInApp.has(product.id)) return;
    if (!product.productId) throw unsupported(`In-app purchase ${product.id} needs its product ID to be checked against ${this.connection.bundleId}`);
    const iap = await getInAppPurchase(this.connection, product.productId, this.ctx);
    if (!iap) throw new ApiError(`In-app purchase ${product.productId} not found in ${this.connection.bundleId}`, { status: 404, code: 'NOT_FOUND', platform: 'apple', retryable: false });
    if (iap.id !== product.id) {
      throw new ApiError(`In-app purchase ${product.productId} of ${this.connection.bundleId} is ${iap.id}, not ${product.id}`, {
        status: 409,
        code: APP_MISMATCH,
        platform: 'apple',
        retryable: false,
      });
    }
    this.verifiedInApp.add(product.id);
  }

  private get ctx() {
    return { budget: this.budget };
  }

  async fetchState(product: ProductRef): Promise<ProductPriceState> {
    const id = subscriptionId(product);
    const entries = await listSubscriptionPriceEntries(this.connection, id, this.ctx);
    const today = (this.now?.() ?? new Date()).toISOString().slice(0, 10);
    const territories: Record<string, TerritoryPriceState> = {};
    const warnings: string[] = [];

    // Group by territory; entries Apple returned without a territory can't be placed at all
    const byTerritory = new Map<string, SubscriptionPriceEntry[]>();
    for (const entry of entries) {
      if (!entry.territory) {
        warnings.push(entry.problem ?? `price ${entry.subscriptionPriceId} has no territory`);
        continue;
      }
      byTerritory.set(entry.territory, [...(byTerritory.get(entry.territory) ?? []), entry]);
    }

    for (const [territory, list] of byTerritory) {
      const future = list.filter((e) => e.startDate !== null && normalizeStartDate(e.startDate) > today);
      const active = list.filter((e) => !future.includes(e));
      const state: TerritoryPriceState = { territory, currency: list.find((e) => e.currency)?.currency ?? '', current: null };
      const problems: { current?: string; scheduled?: string } = {};

      // Current: the active entry with the latest start date (no start date = oldest)
      const key = (e: SubscriptionPriceEntry) => (e.startDate ? normalizeStartDate(e.startDate) : '');
      const latest = active.reduce<string | undefined>((max, e) => (max === undefined || key(e) > max ? key(e) : max), undefined);
      const currentCandidates = active.filter((e) => key(e) === latest);
      if (currentCandidates.length > 1) {
        problems.current = `${currentCandidates.length} prices share the latest start date`;
      } else if (currentCandidates.length === 1) {
        const entry = currentCandidates[0];
        if (entry.problem || !entry.pricePoint || !entry.currency || !isDecimalString(entry.pricePoint.customerPrice)) {
          problems.current = entry.problem ?? `unreadable price ${entry.subscriptionPriceId}`;
        } else {
          state.current = {
            currency: entry.currency,
            amount: normalizeDecimal(entry.pricePoint.customerPrice),
            pricePointId: entry.pricePoint.id,
            ...(isDecimalString(entry.pricePoint.proceeds) ? { proceeds: normalizeDecimal(entry.pricePoint.proceeds) } : {}),
          };
        }
      }

      // Scheduled: Apple keeps one future price per territory. More than one
      // (a create that took effect after an error, or a run stopped between
      // create and delete) is reported, never resolved by picking one.
      if (future.length > 1) {
        problems.scheduled = `${future.length} future prices (${future.map((e) => `${e.pricePoint?.customerPrice ?? '?'} from ${e.startDate}`).join(', ')})`;
      } else if (future.length === 1) {
        const entry = future[0];
        if (entry.problem || !entry.pricePoint || !entry.currency || !isDecimalString(entry.pricePoint.customerPrice)) {
          problems.scheduled = entry.problem ?? `unreadable price ${entry.subscriptionPriceId}`;
        } else {
          state.scheduled = {
            currency: entry.currency,
            amount: normalizeDecimal(entry.pricePoint.customerPrice),
            pricePointId: entry.pricePoint.id,
            startDate: normalizeStartDate(entry.startDate!),
            ...(isDecimalString(entry.pricePoint.proceeds) ? { proceeds: normalizeDecimal(entry.pricePoint.proceeds) } : {}),
          };
          state.refs = { scheduledPriceId: entry.subscriptionPriceId };
        }
      }

      if (problems.current || problems.scheduled) {
        state.problems = problems;
        for (const [slot, message] of Object.entries(problems)) warnings.push(`${territory} ${slot}: ${message}`);
      }
      territories[territory] = state;
    }

    return {
      product,
      capturedAt: new Date().toISOString(),
      territories,
      ...(warnings.length > 0 ? { warnings } : {}),
    };
  }

  /**
   * Current and scheduled prices of one of this app's in-app purchases,
   * found by its product ID among the app's own in-app purchases (so an ID
   * from another app is "not found"). Read only, for export: plans and
   * apply still handle subscriptions only. Manual and automatic prices are
   * both read; an expired entry (end date passed) is ignored, two prices
   * active at once or two future prices in a territory are a problem, never
   * a pick.
   */
  async fetchInAppPurchaseState(productId: string): Promise<ProductPriceState> {
    const iap = await getInAppPurchase(this.connection, productId, this.ctx);
    if (!iap) throw new ApiError(`In-app purchase ${productId} not found in ${this.connection.bundleId}`, { status: 404, code: 'NOT_FOUND', platform: 'apple', retryable: false });
    const { entries, warnings: readWarnings } = await listInAppPurchasePriceEntries(this.connection, iap.id, this.ctx);
    const base = await getBaseTerritoryForProduct(this.connection, iap.id, this.ctx);
    const today = (this.now?.() ?? new Date()).toISOString().slice(0, 10);
    const { territories, warnings: stateWarnings } = inAppPurchaseTerritoryStates(entries, today);
    const warnings: string[] = [...readWarnings, ...stateWarnings];
    const baseTerritory = base ? toAlpha2(base) : undefined;
    if (entries.length > 0 && !baseTerritory) warnings.push('the price schedule has no readable base territory');
    return {
      product: { platform: 'apple', type: 'inapp', id: iap.id, productId: iap.productId },
      capturedAt: new Date().toISOString(),
      territories,
      ...(baseTerritory ? { baseTerritory } : {}),
      ...(warnings.length > 0 ? { warnings } : {}),
    };
  }

  /**
   * Snap each territory's target to that territory's own live price points
   * for this subscription. Reads the ladders of several territories per
   * request (limit 8000), never a static tier table.
   */
  async resolvePricePoints(product: ProductRef, targets: Record<string, ResolveTarget>, options: ResolveOptions = {}): Promise<ResolveResult> {
    const id = subscriptionId(product);
    const result: ResolveResult = { resolved: {}, unresolved: {} };
    const alpha3ByAlpha2 = new Map<string, string>();
    for (const territory of Object.keys(targets)) {
      const alpha3 = alpha2ToAlpha3(territory);
      if (!alpha3) result.unresolved[territory] = `Unknown Apple territory ${territory}`;
      else if (!isDecimalString(targets[territory].amount)) result.unresolved[territory] = `Invalid amount ${JSON.stringify(targets[territory].amount)}`;
      else alpha3ByAlpha2.set(territory, alpha3);
    }
    if (alpha3ByAlpha2.size === 0) return result;

    const ladders = await listSubscriptionPricePointsByTerritory(this.connection, id, [...alpha3ByAlpha2.values()], this.ctx);
    for (const [territory, alpha3] of alpha3ByAlpha2) {
      const target = targets[territory];
      const ladder: TerritoryPricePoint[] = (ladders.get(alpha3) ?? []).filter((p) => isDecimalString(p.customerPrice));
      if (ladder.length === 0) {
        result.unresolved[territory] = `No Apple price points for ${territory}`;
        continue;
      }
      const currency = ladder[0].currency;
      if (currency && currency !== target.currency) {
        result.unresolved[territory] = `${territory} is priced in ${currency}, target is ${target.currency}`;
        continue;
      }
      // Proceeds targets snap on each price point's proceeds (what the developer receives), not its customer price.
      // Price point proceeds follow the account's rate (Small Business Program confirmed on a real account,
      // Dec 2026). Year-2 rates for standard accounts are not used (price points also report proceedsYear2).
      const byProceeds = options.measure === 'proceeds';
      const candidates = byProceeds
        ? ladder.filter((p) => isDecimalString(p.proceeds)).map((p) => ({ ...p, customerPrice: normalizeDecimal(p.proceeds), price: normalizeDecimal(p.customerPrice) }))
        : ladder.map((p) => ({ ...p, customerPrice: normalizeDecimal(p.customerPrice), price: normalizeDecimal(p.customerPrice) }));
      const mode = options.mode ?? 'nearest';
      const amount = normalizeDecimal(target.amount);
      // No point on the mode's side of the target (floor below the lowest point, ceil above the
      // highest): use the nearest point the store has and say so, never skip the territory.
      let snapped = snapToPricePoints(amount, candidates, mode);
      const usedNearest = !snapped;
      if (!snapped) snapped = snapToPricePoints(amount, candidates, 'nearest');
      if (!snapped) {
        result.unresolved[territory] = byProceeds
          ? `No Apple price points with readable proceeds for ${territory}`
          : `No Apple price points for ${territory}`;
        continue;
      }
      const side = mode === 'floor' ? 'at or below' : 'at or above';
      const warning = usedNearest
        ? `No price point ${byProceeds ? 'with proceeds ' : ''}${side} the target ${amount} ${target.currency}; used the nearest one, ${snapped.point.price}${byProceeds ? ` (proceeds ${snapped.point.customerPrice}, ` : ' ('}${snapped.deviation} from the target, ratio ${snapped.deviationRatio})`
        : undefined;
      result.resolved[territory] = {
        currency: target.currency,
        amount: snapped.point.price,
        pricePointId: snapped.point.id,
        ...(isDecimalString(snapped.point.proceeds) ? { proceeds: normalizeDecimal(snapped.point.proceeds) } : {}),
        ...(byProceeds ? { measure: 'proceeds' as const } : {}),
        target: normalizeDecimal(target.amount),
        deviation: snapped.deviation,
        deviationRatio: snapped.deviationRatio,
        ...(warning ? { warning } : {}),
      };
    }
    return result;
  }

  /**
   * Apple's own equivalents of one price point across territories (alpha-2
   * keyed). Fits "same tier everywhere" plans; not used for per-territory
   * targets.
   */
  async equalize(pricePointId: string, territories?: string[]): Promise<Record<string, TerritoryPricePoint>> {
    const alpha3 = territories?.map((t) => alpha2ToAlpha3(t)).filter((t): t is string => Boolean(t));
    const points = await getSubscriptionPricePointEqualizations(this.connection, pricePointId, { territories: alpha3 }, this.ctx);
    const out: Record<string, TerritoryPricePoint> = {};
    for (const point of points) {
      const alpha2 = toAlpha2(point.territory);
      if (alpha2) out[alpha2] = point;
    }
    return out;
  }

  /**
   * The App Store's own conversion out of US dollars, for a strategy currency
   * without an exchange rate (read-only, two reads): the equalizations of the
   * subscription's USA price point nearest USD 100 (`subscriptionStoreRates`,
   * the same as the web dialog's), as each territory's proceeds over the US
   * proceeds. A low point (USD 0.99) would skew the ratio by several percent.
   * The same reads give the local tax factors (`taxFactors`, PRI-265).
   */
  async fetchStoreExchangeRates(state: ProductPriceState): Promise<StoreExchangeRates | undefined> {
    if (state.product.platform !== 'apple' || state.product.type !== 'subscription') return undefined;
    return subscriptionStoreRates(this.connection, subscriptionId(state.product), this.ctx);
  }

  /** A scheduled-price replacement is two requests (create, then delete); everything else one. */
  requestsNeeded(ops: BasePriceOp[], contexts: ApplyContext[]): number {
    return ops.reduce(
      (sum, op, i) => sum + (op.kind === 'schedulePrice' && op.before && contexts[i]?.territoryState?.refs?.scheduledPriceId ? 2 : 1),
      0
    );
  }

  async apply(op: BasePriceOp, context: ApplyContext): Promise<OpResponse> {
    const id = subscriptionId(op.target.product);
    const territory = op.target.territory;
    const preserve = op.options?.preserveCurrentPrice ?? true;

    switch (op.kind) {
      case 'setPrice': {
        try {
          const created = await updateSubscriptionPrice(this.connection, id, op.after!.pricePointId!, territory, undefined, preserve, this.ctx);
          return { createdPriceId: created.id ?? null };
        } catch (error) {
          const scheduled = context.territoryState?.scheduled;
          if (getErrorStatus(error) === 409 && scheduled) {
            // Same wording as the subscription PATCH route: name the scheduled
            // price, never delete anything on a 409
            const apiError = toApiError(error, 'apple');
            const detail = (apiError as { detail?: unknown }).detail;
            throw new ApiError(
              `${typeof detail === 'string' && detail ? detail : apiError.message} (a scheduled price already exists for ${territory}: ${describePrice(scheduled)}. If this is the conflict, clear the scheduled price first, then apply again.)`,
              { status: 409, code: apiError.code, platform: 'apple', retryable: false, cause: error }
            );
          }
          throw error;
        }
      }
      case 'schedulePrice': {
        // Create the new scheduled price first. Only once it exists is the one
        // it replaces deleted; a failed create deletes nothing.
        const created = await updateSubscriptionPrice(
          this.connection,
          id,
          op.after!.pricePointId!,
          territory,
          op.after!.startDate,
          preserve,
          this.ctx
        );
        const replacedId = op.before ? context.territoryState?.refs?.scheduledPriceId : undefined;
        if (!replacedId) return { createdPriceId: created.id ?? null };
        try {
          await deleteSubscriptionPrice(this.connection, replacedId, this.ctx);
          return { createdPriceId: created.id ?? null, deletedPriceId: replacedId };
        } catch (error) {
          if (getErrorStatus(error) === 404) return { createdPriceId: created.id ?? null, deletedPriceId: replacedId };
          // Any other failure: don't report this as done. The territory now has
          // two scheduled prices and the replaced one can still go live; the op
          // fails (run incomplete), the run log records the created price, and a
          // resume reports the two prices rather than guessing which to keep.
          // replacedPriceId marks the half-done replacement, so undo lists the two scheduled prices
          const partialResponse = { createdPriceId: created.id ?? null, replacedPriceId: replacedId };
          const failure = isBudgetExceeded(error)
            ? new ApiError(
                `New scheduled price ${created.id ?? ''} created in ${territory}, but the request budget ran out before the one it replaces (${replacedId}) could be deleted. Delete one of the two scheduled prices.`,
                { status: 429, code: 'BUDGET_EXCEEDED', platform: 'apple', retryable: false, cause: error }
              )
            : (() => {
                const apiError = toApiError(error, 'apple');
                return new ApiError(
                  `New scheduled price ${created.id ?? ''} created in ${territory}, but the one it replaces (${replacedId}) could not be deleted: ${apiError.message}. The territory now has two scheduled prices; delete one of the two scheduled prices.`,
                  { status: apiError.status, code: apiError.code, platform: 'apple', retryable: false, cause: error }
                );
              })();
          throw Object.assign(failure, { partialResponse });
        }
      }
      case 'deleteScheduled': {
        const scheduled = context.territoryState?.scheduled;
        const priceId = context.territoryState?.refs?.scheduledPriceId;
        if (!scheduled || !priceId || !op.before || !samePrice('apple', scheduled, op.before, 'scheduled') || !decimalEquals(scheduled.amount, op.before.amount)) {
          throw new ApiError(`No scheduled price matching the plan in ${territory}; nothing deleted`, {
            status: 409,
            code: 'STATE_CHANGED',
            platform: 'apple',
            retryable: false,
          });
        }
        await deleteSubscriptionPrice(this.connection, priceId, this.ctx);
        return { deletedPriceId: priceId };
      }
      case 'removePrice':
        throw unsupported("Apple can't remove a territory's current price");
    }
  }

  inverse(op: BasePriceOp) {
    return invertOp(op);
  }

  // -------------------------------------------------------------------------
  // Offers (read-only)

  /** Every offer of the subscription (intro, promotional, offer codes, win-back), with prices per territory */
  async fetchOffers(product: ProductRef): Promise<StoreOffer[]> {
    // In-app purchases: their offer codes (the only offer kind App Store Connect has for them)
    if (product.platform === 'apple' && product.type === 'inapp') return listInAppPurchaseOfferCodes(this.connection, product.id, this.ctx);
    return listSubscriptionOffers(this.connection, subscriptionId(product), this.ctx);
  }

  /** One offer by store ID or key; null if the subscription has none */
  async fetchOffer(product: ProductRef, kind: AppleOfferKind, idOrKey: string): Promise<StoreOffer | null> {
    return getSubscriptionOffer(this.connection, subscriptionId(product), kind, idOrKey, this.ctx);
  }

  /** The subscription's billing period, as an ISO duration */
  async fetchBillingPeriod(product: ProductRef): Promise<BillingPeriod> {
    const id = subscriptionId(product);
    const subscription = await getSubscriptionById(this.connection, id, this.ctx);
    if (!subscription) throw new ApiError(`Subscription ${id} not found`, { status: 404, code: 'NOT_FOUND', platform: 'apple', retryable: false });
    const period = appleSubscriptionPeriodToIso(subscription.period);
    if (!period) {
      throw new ApiError(`Subscription ${id} has an unknown billing period ${JSON.stringify(subscription.period)}`, {
        status: 422,
        code: 'UNKNOWN_PERIOD',
        platform: 'apple',
        retryable: false,
      });
    }
    return period;
  }

  /** Each territory's valid subscription price points (alpha-2 keyed), for offer derivation */
  async fetchPriceLadders(product: ProductRef, territories: string[]): Promise<Record<string, PriceLadder>> {
    const id = subscriptionId(product);
    const alpha3 = [...new Set(territories)].map((t) => alpha2ToAlpha3(t)).filter((t): t is string => Boolean(t));
    if (alpha3.length === 0) return {};
    const ladders = await listSubscriptionPricePointsByTerritory(this.connection, id, alpha3, this.ctx);
    const out: Record<string, PriceLadder> = {};
    for (const [territory, points] of ladders) {
      const alpha2 = toAlpha2(territory);
      if (!alpha2) continue;
      out[alpha2] = {
        ...(points[0]?.currency ? { currency: points[0].currency } : {}),
        points: points.map((p) => ({ id: p.id, customerPrice: p.customerPrice, proceeds: p.proceeds })),
      };
    }
    return out;
  }

  /**
   * Preview a percent-of-current offer. Refuses a rule that can't apply
   * (free trial, weeks against months, bad percent) after reading only the
   * billing period; then reads the current prices and each territory's
   * price points and derives the offer price per territory. Reads only.
   */
  async previewOffer(
    product: ProductRef,
    options: { rule: PercentOfCurrentRule; mode: OfferMode; duration: OfferDuration; territories?: 'all' | string[]; deviationThreshold?: Decimal }
  ): Promise<OfferDerivation> {
    const offer = { mode: options.mode, duration: options.duration };
    const billingPeriod = await this.fetchBillingPeriod(product);
    assertDerivableOffer(options.rule, offer, billingPeriod);
    const base = await this.fetchState(product);
    const ladders = await this.fetchPriceLadders(product, this.ladderTerritories(base, options.territories));
    return deriveOfferPrices({
      rule: options.rule,
      offer,
      billingPeriod,
      base,
      ladders,
      territories: options.territories,
      deviationThreshold: options.deviationThreshold,
    });
  }

  private ladderTerritories(base: ProductPriceState, territories: 'all' | string[] | undefined): string[] {
    return territories === undefined || territories === 'all' ? Object.keys(base.territories) : territories;
  }

  // -------------------------------------------------------------------------
  // Offer plans (reads only)

  /**
   * Plan offers from specs: reads each product's billing period, current
   * prices, price points and existing offers once, then plans every offer
   * (create, re-price, leave alone or refuse) into one ChangeSet. Several
   * products, each with its own offer key, go in one plan. Reads only.
   */
  async planOffers(input: {
    app: AppRef;
    offers: OfferSpec[];
    inAppOffers?: InAppOfferSpec[];
    deviationThreshold?: Decimal;
    today?: string;
    id?: string;
    createdAt?: string;
    description?: string;
  }): Promise<OfferPlan> {
    this.assertApp(input.app);
    const products = new Map<string, { billingPeriod?: BillingPeriod; base?: ProductPriceState; ladders?: Record<string, PriceLadder>; storeRates?: StoreExchangeRates | null; offers: Map<string, StoreOffer[]> }>();
    const inputs: OfferPlanInput[] = [];
    // Strategy pricing judges PPP staleness at the plan's own date
    const now = input.createdAt ? new Date(input.createdAt) : (this.now?.() ?? new Date());
    for (const spec of input.offers) {
      const product = spec.productRef;
      const id = subscriptionId(product);
      let cache = products.get(id);
      if (!cache) {
        await this.verifyProduct(product);
        cache = { offers: new Map() };
        products.set(id, cache);
      }
      cache.billingPeriod ??= await this.fetchBillingPeriod(product);
      cache.base ??= await this.fetchState(product);
      const needsLadders = spec.pricing.type === 'percentOfCurrent' || spec.pricing.type === 'fixed' || spec.pricing.type === 'strategy';
      if (needsLadders && !cache.ladders) cache.ladders = await this.fetchPriceLadders(product, Object.keys(cache.base.territories));
      // A strategy currency no offline rate covers is priced at Apple's own conversion (PRI-197), read once per product only then
      if (spec.pricing.type === 'strategy' && cache.storeRates === undefined) {
        const territories = spec.territories === 'all' ? Object.keys(cache.base.territories) : spec.territories;
        const offline = strategyOfferTargets(spec.pricing, cache.base, { territories, now });
        if (offline.needsStoreRates.length > 0) cache.storeRates = (await this.fetchStoreExchangeRates(cache.base)) ?? null;
      }
      if (!cache.offers.has(spec.kind)) {
        cache.offers.set(spec.kind, await listSubscriptionOffersOfKind(this.connection, id, spec.kind as AppleOfferKind, this.ctx));
      }
      inputs.push({
        spec,
        billingPeriod: cache.billingPeriod,
        base: cache.base,
        ladders: cache.ladders ?? {},
        existing: cache.offers.get(spec.kind)!,
        ...(input.deviationThreshold ? { deviationThreshold: input.deviationThreshold } : {}),
        ...(spec.pricing.type === 'strategy' ? { now } : {}),
        ...(spec.pricing.type === 'strategy' && cache.storeRates ? { storeRates: cache.storeRates } : {}),
      });
    }
    const plan = planOfferChanges({
      app: input.app,
      inputs,
      today: input.today ?? (this.now?.() ?? new Date()).toISOString().slice(0, 10),
      ...(input.id ? { id: input.id } : {}),
      ...(input.createdAt ? { createdAt: input.createdAt } : {}),
      ...(input.description ? { description: input.description } : {}),
    });
    if (!input.inAppOffers?.length) return plan;
    return withInAppOffers(plan, await this.planInAppOfferCodes(input.inAppOffers, input.createdAt));
  }

  /** Plan activating or deactivating one of an in-app purchase's offer codes (reads only) */
  async planInAppOfferLifecycle(input: { app: AppRef; productId: string; key: string; action: 'activate' | 'deactivate' | 'delete'; createdAt?: string }): Promise<OfferPlan> {
    this.assertApp(input.app);
    const product = await this.findInAppPurchase(input.productId);
    const existing = await listInAppPurchaseOfferCodes(this.connection, (product as { id: string }).id, this.ctx);
    return planInAppOfferLifecycle({ app: input.app, product, kind: APPLE_IAP_OFFER_CODE_KIND, key: input.key, action: input.action, existing, ...(input.createdAt ? { createdAt: input.createdAt } : {}) }, (createdAt) =>
      planOfferChanges({ app: input.app, inputs: [], ...(createdAt ? { createdAt } : {}) })
    );
  }

  /**
   * Read what the in-app purchase offer codes of an offer plan spec need: the
   * in-app purchase (found by product ID in the app's own list: the
   * ownership check), its prices, its price points in the territories it is
   * priced in, and its offer codes; then plan them.
   */
  private async planInAppOfferCodes(specs: InAppOfferSpec[], createdAt?: string): Promise<InAppOfferPlanPart> {
    const cache = new Map<string, { product: ProductRef; base: ProductPriceState; ladders: Record<string, PriceLadder>; offers: StoreOffer[]; storeRates?: StoreExchangeRates }>();
    const inputs: InAppOfferPlanInput[] = [];
    const now = createdAt ? new Date(createdAt) : new Date();
    for (const spec of specs) {
      if (spec.kind !== APPLE_IAP_OFFER_CODE_KIND) throw unsupported(`${spec.kind} offers belong to a Google Play app`);
      let data = cache.get(spec.product);
      if (!data) {
        const base = await this.fetchInAppPurchaseState(spec.product);
        const product = base.product;
        if (product.platform !== 'apple' || product.type !== 'inapp') throw unsupported('Not an App Store in-app purchase');
        this.verifiedInApp.add(product.id); // found in the app's own list by product ID just now
        const alpha3 = Object.keys(base.territories).map((t) => alpha2ToAlpha3(t)).filter((t): t is string => Boolean(t));
        const byTerritory = alpha3.length ? await listInAppPurchasePricePointsByTerritory(this.connection, product.id, alpha3, this.ctx) : new Map();
        const ladders: Record<string, PriceLadder> = {};
        for (const [territory, points] of byTerritory) {
          const alpha2 = toAlpha2(territory);
          if (!alpha2) continue;
          ladders[alpha2] = { ...(points[0]?.currency ? { currency: points[0].currency } : {}), points: points.map((p: { id: string; customerPrice: string; proceeds?: string }) => ({ id: p.id, customerPrice: p.customerPrice, ...(p.proceeds ? { proceeds: p.proceeds } : {}) })) };
        }
        data = { product, base, ladders, offers: await listInAppPurchaseOfferCodes(this.connection, product.id, this.ctx) };
        cache.set(spec.product, data);
      }
      // A strategy currency no offline rate covers is priced at Apple's own conversion (PRI-197), read once per product,
      // by the first strategy offer that needs it (an earlier one that didn't leaves it unread: PRI-274)
      if (spec.pricing.type === 'strategy' && data.storeRates === undefined) {
        const territories = spec.territories === 'all' ? Object.keys(data.base.territories) : spec.territories;
        const offline = strategyOfferTargets(spec.pricing, data.base, { territories, now });
        const id = data.product.platform === 'apple' ? data.product.id : '';
        if (offline.needsStoreRates.length > 0) data.storeRates = await inAppPurchaseStoreRates(this.connection, id, this.ctx);
      }
      inputs.push({ spec, product: data.product, base: data.base, existing: data.offers, ladders: data.ladders, now, ...(data.storeRates ? { storeRates: data.storeRates } : {}) });
    }
    return planInAppOfferChanges(inputs, createdAt ? { now: createdAt } : {});
  }

  /** Plan ending, re-activating or deleting one existing offer. Reads only. */
  async planOfferLifecycle(input: Omit<OfferLifecycleInput, 'existing'>): Promise<OfferPlan> {
    this.assertApp(input.app);
    await this.verifyProduct(input.product);
    const existing = await listSubscriptionOffersOfKind(this.connection, subscriptionId(input.product), input.kind, this.ctx);
    return planOfferLifecycle({ ...input, existing });
  }

  // -------------------------------------------------------------------------
  // Sync from a rules file (reads only)

  /**
   * What sync needs for each product a rules file names with a syncWithBase
   * rule, each read once: app ownership, billing period, base prices (or the
   * state a base plan was made against, from `states`) and the offers of
   * every kind the rules name. Price points, the expensive read (one request
   * per 10 territories), are read only for offers a rule can price (found,
   * known terms, not a free trial), and only for the offer's territories
   * within the rule's `territories`. Products without a syncWithBase rule
   * aren't read at all. `ladderTerritories` records what was read. Reads only.
   */
  async readRuleProducts(rules: OfferRules, options: { states?: ProductPriceState[] } = {}): Promise<OfferSyncProduct[]> {
    this.assertApp(rules.app);
    const active = rules.offers.filter((r) => r.syncWithBase);
    const out: OfferSyncProduct[] = [];
    for (const product of ruleProducts({ offers: active })) {
      const id = subscriptionId(product);
      const key = productKey(product);
      const productRules = active.filter((r) => productKey(r.product) === key);
      await this.verifyProduct(product);
      const billingPeriod = await this.fetchBillingPeriod(product);
      const base = options.states?.find((s) => productKey(s.product) === key) ?? (await this.fetchState(product));
      const offers: StoreOffer[] = [];
      for (const kind of [...new Set(productRules.map((r) => r.kind as AppleOfferKind))]) {
        offers.push(...(await listSubscriptionOffersOfKind(this.connection, id, kind, this.ctx)));
      }
      const wanted = new Set<string>();
      for (const rule of productRules) {
        const matches = findRuleOffer(rule, offers);
        if (matches.length !== 1) continue; // missing or ambiguous: reported without pricing
        const offer = matches[0];
        if (!offer.mode || !offer.duration || offer.mode === 'FREE_TRIAL') continue; // the rule can't price it
        const own = [...Object.keys(offer.prices), ...Object.keys(offer.territoryProblems ?? {})];
        const list = rule.territories && rule.territories !== 'all' ? rule.territories : undefined;
        const territories = !list ? own : own.filter((t) => list.includes(t));
        // A territory without a base price can't be priced; its price points aren't needed
        for (const t of territories) if (base.territories[t]) wanted.add(t);
      }
      const ladderTerritories = [...wanted].sort();
      const ladders = ladderTerritories.length > 0 ? await this.fetchPriceLadders(product, ladderTerritories) : {};
      out.push({ product, billingPeriod, base, ladders, offers, ladderTerritories });
    }
    return out;
  }

  /**
   * Plan keeping the rules file's syncWithBase offers in step: against the
   * target prices of `base` (a base-price plan, whose ops come first), or
   * today's prices without one. Pass the states `base` was planned against
   * to avoid reading them again. Reads only.
   */
  async planOfferSync(input: {
    rules: OfferRules;
    base?: ChangeSet;
    states?: ProductPriceState[];
    scheduledBase?: ScheduledBasePolicy;
    id?: string;
    createdAt?: string;
    description?: string;
  }): Promise<OfferSyncPlan> {
    const products = await this.readRuleProducts(input.rules, input.states ? { states: input.states } : {});
    return planOfferSync({
      app: input.rules.app,
      rules: input.rules.offers,
      products,
      ...(input.base ? { base: input.base } : {}),
      ...(input.scheduledBase ? { scheduledBase: input.scheduledBase } : {}),
      ...(input.id ? { id: input.id } : {}),
      createdAt: input.createdAt ?? (this.now?.() ?? new Date()).toISOString(),
      ...(input.description ? { description: input.description } : {}),
    });
  }

  /** The executor's app check: the plan must be for the adapter's app (bundle ID) */
  verifyApp(app: AppRef): void {
    this.assertApp(app);
  }

  /** The plan's app must be the adapter's app; an adapter without a bundle ID matches nothing */
  private assertApp(app: AppRef): void {
    if (!('bundleId' in app) || !this.connection.bundleId || app.bundleId !== this.connection.bundleId) {
      throw new ApiError(`The plan is for ${'bundleId' in app ? app.bundleId : app.packageName}, but the session is for ${this.connection.bundleId || 'no app'}`, {
        status: 409,
        code: 'APP_MISMATCH',
        platform: 'apple',
        retryable: false,
      });
    }
  }

  // -------------------------------------------------------------------------
  // Offer writes (called by the executor after it has checked the offer's state)

  /** An intro offer op sends one request per pending territory; every other offer op one */
  offerRequestsNeeded(op: AnyOfferOp, context: OfferApplyContext): number {
    if (!isAppleOfferOp(op)) return 1;
    if (op.target.offer.kind === 'apple.intro') return Math.max(1, context.pending?.length ?? Object.keys((op.after ?? op.before)!.prices).length);
    return 1;
  }

  async applyOffer(op: AnyOfferOp, context: OfferApplyContext): Promise<OpResponse> {
    if (isInAppOfferOp(op) && op.target.offer.kind === APPLE_IAP_OFFER_CODE_KIND) {
      try {
        return await this.applyIapOfferCode(op, context);
      } catch (error) {
        throw explainOfferRefusal(error, op);
      }
    }
    if (!isAppleOfferOp(op)) throw unsupported('The Apple adapter applies App Store offer ops only');
    const id = subscriptionId(op.target.product);
    try {
      switch (op.target.offer.kind) {
        case 'apple.promo':
          return await this.applyPromo(id, op, context);
        case 'apple.intro':
          return await this.applyIntro(id, op, context);
        case 'apple.offerCode':
          return await this.applyOfferCode(id, op, context);
        case 'apple.winBack':
          return await this.applyWinBack(id, op, context);
        default:
          throw unsupported(`Unknown offer kind ${op.target.offer.kind}`);
      }
    } catch (error) {
      throw explainOfferRefusal(error, op);
    }
  }

  private storeId(op: OfferOp, context: OfferApplyContext): string {
    const id = context.offer?.storeId;
    if (!id) throw unsupported(`The ${offerKindLabel(op.target.offer.kind)} "${op.target.offer.key}" has no store ID to act on`);
    return id;
  }

  private async applyPromo(subscription: string, op: OfferOp, context: OfferApplyContext): Promise<OpResponse> {
    switch (op.kind) {
      case 'createOffer': {
        const after = op.after!;
        const created = await createPromotionalOffer(
          this.connection,
          {
            subscriptionId: subscription,
            name: after.name ?? after.key,
            offerCode: after.key,
            duration: isoToAppleOfferDuration(after.duration),
            offerMode: after.mode,
            numberOfPeriods: after.periods,
            prices: offerPrices(after.prices),
          },
          this.ctx
        );
        return { createdOfferId: created.id, territories: Object.keys(after.prices).length };
      }
      case 'updateOfferPrices': {
        const offerId = this.storeId(op, context);
        const refs = context.offer?.priceRefs ?? {};
        const observed = (context.observed as OfferState | null)?.prices ?? {};
        const keep: string[] = [];
        const add: Record<string, OfferTerritoryPrice> = {};
        for (const [territory, price] of Object.entries(op.after!.prices)) {
          if (refs[territory] && sameOfferPrice(observed[territory], price)) keep.push(refs[territory]);
          else add[territory] = price;
        }
        await replacePromotionalOfferPrices(this.connection, offerId, keep, offerPrices(add), this.ctx);
        return { offerId, kept: keep.length, replaced: Object.keys(add).length };
      }
      case 'deleteOffer': {
        const offerId = this.storeId(op, context);
        await deletePromotionalOffer(this.connection, offerId, this.ctx);
        return { deletedOfferId: offerId };
      }
      default:
        throw unsupported('Apple promotional offers have no active switch or end date');
    }
  }

  private async applyIntro(subscription: string, op: OfferOp, context: OfferApplyContext): Promise<OpResponse> {
    const state = (op.after ?? op.before)!;
    const pending = context.pending ?? [];
    const done: string[] = [];
    const ids: Record<string, string> = {};
    const step = async (territory: string, run: () => Promise<string | void>) => {
      try {
        const result = await run();
        if (result) ids[territory] = result;
        done.push(territory);
      } catch (error) {
        if (done.length === 0) throw error;
        // Some territories were written: say so, so the run log is truthful. A resume skips them.
        const apiError = toApiError(error, 'apple');
        const detail = error instanceof AppleApiError ? error.detail : apiError.message;
        const partial = new ApiError(`${territory} failed after ${done.length} of ${pending.length} territories were written (${done.join(', ')}): ${detail}. Resume the run to continue with the rest.`, {
          status: apiError.status,
          ...(apiError.code !== undefined ? { code: apiError.code } : {}),
          platform: 'apple',
          retryable: false,
          details: { written: [...done] },
          cause: error,
        });
        // The executor records this in the run log: a resume and an undo then know exactly which resources exist
        // A create also says which territories it sent (the written ones, and this one unless Apple
        // definitely refused it or nothing was sent; the rest never were), so a resume adopts an
        // identical offer only where this run could have made it
        const sent = failedSendMayHaveTakenEffect(error) ? [...done, territory] : [...done];
        Object.assign(partial, {
          partialResponse: {
            territories: done.length,
            ...(Object.keys(ids).length ? { createdIds: { ...ids } } : {}),
            ...(op.kind === 'createOffer' ? { sentTerritories: sent } : {}),
          },
        });
        throw partial;
      }
    };
    for (const territory of pending) {
      const ref = context.storeRefs?.[territory];
      switch (op.kind) {
        case 'createOffer': {
          const price = state.prices[territory];
          await step(territory, async () =>
            (
              await createIntroductoryOffer(
                this.connection,
                {
                  subscriptionId: subscription,
                  territory,
                  ...(price.free ? {} : { pricePointId: price.pricePointId }),
                  duration: isoToAppleOfferDuration(state.duration),
                  offerMode: state.mode,
                  numberOfPeriods: state.periods,
                  ...(state.schedule?.start ? { startDate: state.schedule.start } : {}),
                  ...(state.schedule?.end ? { endDate: state.schedule.end } : {}),
                },
                this.ctx
              )
            ).id
          );
          break;
        }
        case 'deactivateOffer':
        case 'activateOffer':
          if (!ref) throw unsupported(`${territory}: no introductory offer resource to update`);
          await step(territory, () => setIntroductoryOfferEndDate(this.connection, ref, op.after!.schedule?.end ?? null, this.ctx));
          break;
        case 'deleteOffer':
          if (!ref) throw unsupported(`${territory}: no introductory offer resource to delete`);
          await step(territory, async () => {
            try {
              await deleteIntroductoryOffer(this.connection, ref, this.ctx);
            } catch (error) {
              if (getErrorStatus(error) !== 404) throw error; // already gone: done
            }
          });
          break;
        default:
          throw unsupported("Apple can't change an introductory offer's price; end or delete it and create a new one");
      }
    }
    return { territories: done.length, ...(Object.keys(ids).length ? { createdIds: ids } : {}) };
  }

  private async applyOfferCode(subscription: string, op: OfferOp, context: OfferApplyContext): Promise<OpResponse> {
    switch (op.kind) {
      case 'createOffer': {
        const after = op.after!;
        if (after.eligibility?.type !== 'apple.offerCode') throw unsupported('An offer code needs its eligibility');
        const created = await createOfferCode(
          this.connection,
          {
            subscriptionId: subscription,
            name: after.key,
            customerEligibilities: after.eligibility.customerEligibilities,
            offerEligibility: after.eligibility.offerEligibility,
            duration: isoToAppleOfferDuration(after.duration),
            offerMode: after.mode,
            numberOfPeriods: after.periods,
            ...(after.autoRenewEnabled !== undefined ? { autoRenewEnabled: after.autoRenewEnabled } : {}),
            prices: offerPrices(after.prices),
          },
          this.ctx
        );
        return { createdOfferId: created.id, territories: Object.keys(after.prices).length };
      }
      case 'deactivateOffer':
      case 'activateOffer': {
        const offerId = this.storeId(op, context);
        await setOfferCodeActive(this.connection, offerId, op.kind === 'activateOffer', this.ctx);
        return { offerId, active: op.kind === 'activateOffer' };
      }
      default:
        throw unsupported(
          op.kind === 'deleteOffer'
            ? "App Store Connect's API can't delete an offer code; deactivate it instead"
            : "Apple can't change an offer code's prices; create a new offer code and deactivate this one"
        );
    }
  }

  /** In-app purchase offer codes: create with prices, activate, deactivate. Never delete or re-price (the API has neither). */
  private async applyIapOfferCode(op: InAppOfferOp, context: OfferApplyContext): Promise<OpResponse> {
    const product = op.target.product;
    if (product.platform !== 'apple' || product.type !== 'inapp') throw unsupported('An App Store in-app purchase offer code belongs to an App Store in-app purchase');
    switch (op.kind) {
      case 'createOffer': {
        const after = op.after as AppleIapOfferCodeState;
        const prices = Object.entries(after.prices).map(([territory, price]) => {
          if (!price.pricePointId) throw unsupported(`The offer code price in ${territory} names no price point`);
          return { territory, pricePointId: price.pricePointId };
        });
        const created = await createInAppPurchaseOfferCode(
          this.connection,
          { inAppPurchaseId: product.id, name: after.key, customerEligibilities: after.eligibilities, prices },
          this.ctx
        );
        return { createdOfferId: created.id, territories: prices.length };
      }
      case 'activateOffer':
      case 'deactivateOffer': {
        const offerId = context.offer?.storeId;
        if (!offerId) throw unsupported(`The in-app purchase offer code "${op.target.offer.key}" has no store ID to act on`);
        await setInAppPurchaseOfferCodeActive(this.connection, offerId, op.kind === 'activateOffer', this.ctx);
        return { offerId, active: op.kind === 'activateOffer' };
      }
      default:
        throw unsupported(
          op.kind === 'deleteOffer'
            ? "App Store Connect's API can't delete an in-app purchase offer code; deactivate it instead"
            : "Apple can't change an offer code's prices; create a new offer code and deactivate this one"
        );
    }
  }

  private async applyWinBack(subscription: string, op: OfferOp, context: OfferApplyContext): Promise<OpResponse> {
    switch (op.kind) {
      case 'createOffer': {
        const after = op.after!;
        if (after.eligibility?.type !== 'apple.winBack' || !after.schedule?.start) throw unsupported('A win-back offer needs its eligibility and a start date');
        const created = await createWinBackOffer(
          this.connection,
          {
            subscriptionId: subscription,
            referenceName: after.name ?? after.key,
            offerId: after.key,
            duration: isoToAppleOfferDuration(after.duration),
            offerMode: after.mode,
            periodCount: after.periods,
            paidSubscriptionDurationInMonths: after.eligibility.paidSubscriptionDurationInMonths,
            timeSinceLastSubscribedInMonths: after.eligibility.timeSinceLastSubscribedInMonths,
            ...(after.eligibility.waitBetweenOffersInMonths !== undefined ? { waitBetweenOffersInMonths: after.eligibility.waitBetweenOffersInMonths } : {}),
            startDate: after.schedule.start,
            ...(after.schedule.end ? { endDate: after.schedule.end } : {}),
            priority: after.priority ?? 'NORMAL',
            ...(after.promotionIntent ? { promotionIntent: after.promotionIntent } : {}),
            prices: offerPrices(after.prices),
          },
          this.ctx
        );
        return { createdOfferId: created.id, territories: Object.keys(after.prices).length };
      }
      case 'deactivateOffer':
      case 'activateOffer': {
        const offerId = this.storeId(op, context);
        await updateWinBackOffer(this.connection, offerId, { endDate: op.after!.schedule?.end ?? null }, this.ctx);
        return { offerId, endDate: op.after!.schedule?.end ?? null };
      }
      case 'deleteOffer': {
        const offerId = this.storeId(op, context);
        await deleteWinBackOffer(this.connection, offerId, this.ctx);
        return { deletedOfferId: offerId };
      }
      default:
        throw unsupported("Apple's win-back offer update has no prices; create a new win-back offer and end or delete this one");
    }
  }
}

function offerPrices(prices: Record<string, OfferTerritoryPrice>): OfferPriceInput[] {
  return Object.keys(prices)
    .sort()
    .map((territory) => ({ territory, ...(prices[territory].free ? {} : { pricePointId: prices[territory].pricePointId }) }));
}

const VERBS: Record<OfferOp['kind'] | InAppOfferOp['kind'], string> = {
  createOffer: 'create',
  updateOffer: 'change',
  updateOfferPrices: 'change the prices of',
  deactivateOffer: 'deactivate',
  activateOffer: 'reactivate',
  deleteOffer: 'delete',
};

/** What Apple's refusal most likely means for this kind of write */
function refusalHint(op: OfferOp | InAppOfferOp, status: number | undefined): string | undefined {
  if (status !== 409 && status !== 422 && status !== 400) return undefined;
  const kind = op.target.offer.kind;
  if (kind === 'apple.promo' && op.kind === 'createOffer') {
    return 'A subscription can have at most 10 promotional offers, and an offer code must be unique across its subscription group';
  }
  if (kind === 'apple.promo' && op.kind === 'updateOfferPrices') {
    return "Only a promotional offer's prices can change; its duration, mode and number of periods can't be edited, and every price must be one of this subscription's price points";
  }
  if (kind === 'apple.intro' && op.kind === 'createOffer') return 'Apple allows one introductory offer per territory at a time; check for an overlapping offer';
  if (kind === APPLE_IAP_OFFER_CODE_KIND && op.kind === 'createOffer') {
    return "Check the offer code name is unique for this in-app purchase and every price is one of its price points";
  }
  if (kind === 'apple.offerCode' && op.kind === 'createOffer') return 'Check the offer code name is unique and the eligibility fits the offer mode';
  if (kind === 'apple.winBack' && op.kind === 'createOffer') {
    return 'Check the offer ID is unique, the start date is not in the past, and the eligibility months are within Apple\'s limits';
  }
  return undefined;
}

/**
 * Turn an App Store Connect refusal into an error that says which offer write
 * was refused and why, keeping the status and code (a spent budget stays
 * BUDGET_EXCEEDED so the run stops).
 */
export function explainOfferRefusal(error: unknown, op: OfferOp | InAppOfferOp): unknown {
  if (isBudgetExceeded(error) || !(error instanceof ApiError)) return error;
  if (error.code === 'UNSUPPORTED_OPERATION') return error;
  const detail = error instanceof AppleApiError ? error.detail || error.title : error.message;
  const hint = refusalHint(op, error.status);
  const explained = new ApiError(
    `Apple refused to ${VERBS[op.kind]} the ${offerKindLabel(op.target.offer.kind)} "${op.target.offer.key}": ${detail}${hint ? `. ${hint}.` : ''}`,
    { status: error.status, ...(error.code !== undefined ? { code: error.code } : {}), platform: 'apple', retryable: error.retryable, details: error.details, cause: error }
  );
  // Keep what was written before the refusal (intro offers created in some territories)
  const partial = (error as { partialResponse?: unknown }).partialResponse;
  if (partial) Object.assign(explained, { partialResponse: partial });
  return explained;
}
