// A stateful fake of the Google Play endpoints one-time product offers use,
// for tests that mock googlePlayFetch. It follows the Android Publisher v3
// discovery document (revision 20261216) where it is specific and makes these
// assumptions where it isn't (to be confirmed against a real Play test app):
//   - offers:batchUpdate with allowMissing creates a missing offer as DRAFT
//     (the updateMask is ignored then, as documented) and updates an existing
//     one by its updateMask otherwise
//   - activate works on DRAFT and INACTIVE offers, deactivate on ACTIVE ones;
//     anything else answers 400
//   - offers:batchDelete deletes DRAFT offers and answers 400 for any other
//   - an absoluteDiscount must be in the currency Play bills the region in at
//     the regions version sent ("Invalid currency for region code ...")
//   - proto3 JSON: zero units and unset redemptionLimit are left out
// Nothing here talks to a network.

import { ApiError } from '@/lib/utils/api-error';
import type { RequestBudget } from '@/lib/utils/request-budget';

type Money = { currencyCode: string; units?: string; nanos?: number };
type Resource = Record<string, unknown> & { offerId: string; state: string };

export const OT_PKG = 'com.example.app';
export const OT_PRODUCT = 'coins_100';
export const OT_OPTION = 'buy';

const FX: Record<string, { currency: string; perUsd: number }> = {
  US: { currency: 'USD', perUsd: 1 },
  GB: { currency: 'GBP', perUsd: 0.8 },
  DE: { currency: 'EUR', perUsd: 0.9 },
  JP: { currency: 'JPY', perUsd: 150 },
};

export function otMoney(currency: string, amount: string): Money {
  const [units, fraction = ''] = amount.split('.');
  const nanos = Number(fraction.padEnd(9, '0').slice(0, 9));
  return { currencyCode: currency, ...(units !== '0' ? { units } : {}), ...(nanos ? { nanos } : {}) };
}

function httpError(status: number, message: string): ApiError {
  return new ApiError(message, { status, code: status, platform: 'google' });
}

export interface OtCall {
  method: string;
  path: string;
  query?: Record<string, unknown>;
  body?: unknown;
}

export class FakePlayOneTimeOffers {
  calls: OtCall[] = [];
  regionsVersion = '2025/03';
  /** Regions whose live billing currency differs from FX (e.g. AR in USD after ARS) */
  extraRegions: Record<string, { currency: string; perUsd: number }> = {};
  product: Record<string, unknown> = {
    packageName: OT_PKG,
    productId: OT_PRODUCT,
    purchaseOptions: [
      {
        purchaseOptionId: OT_OPTION,
        state: 'ACTIVE',
        buyOption: { legacyCompatible: true },
        regionalPricingAndAvailabilityConfigs: [
          { regionCode: 'US', price: otMoney('USD', '4.99'), availability: 'AVAILABLE' },
          { regionCode: 'GB', price: otMoney('GBP', '3.99'), availability: 'AVAILABLE' },
          { regionCode: 'DE', price: otMoney('EUR', '4.49'), availability: 'AVAILABLE' },
        ],
      },
    ],
    regionsVersion: { version: '2025/03' },
  };
  offers = new Map<string, Resource>();
  private failures: Array<{ match: (c: OtCall) => boolean; status: number; tookEffect: boolean }> = [];

  seed(resource: Record<string, unknown>): void {
    const r = { packageName: OT_PKG, productId: OT_PRODUCT, purchaseOptionId: OT_OPTION, ...structuredClone(resource) } as unknown as Resource;
    this.offers.set(r.offerId, r);
  }

  failNext(match: (c: OtCall) => boolean, status: number, options: { tookEffect?: boolean } = {}): void {
    this.failures.push({ match, status, tookEffect: options.tookEffect ?? false });
  }

  /** Requests that change the store (convertRegionPrices is a read-only calculation) */
  writes(): string[] {
    return this.calls.filter((c) => c.method !== 'GET' && !c.path.endsWith(':convertRegionPrices')).map((c) => `${c.method} ${c.path.replace(/^.*\/oneTimeProducts\//, '')}`);
  }

  handle = async (_credentials: unknown, path: string, options: { method?: string; body?: unknown; query?: Record<string, unknown>; budget?: RequestBudget } = {}): Promise<unknown> => {
    const method = options.method ?? 'GET';
    options.budget?.consume('google');
    const call: OtCall = { method, path, ...(options.query ? { query: options.query } : {}), ...(options.body !== undefined ? { body: structuredClone(options.body) } : {}) };
    this.calls.push(call);
    const failure = this.failures.find((f) => f.match(call));
    if (failure) {
      this.failures.splice(this.failures.indexOf(failure), 1);
      if (failure.tookEffect) this.route(method, path, options);
      throw httpError(failure.status, `injected ${failure.status}`);
    }
    return this.route(method, path, options);
  };

  private liveCurrency(region: string): string | undefined {
    return (this.extraRegions[region] ?? FX[region])?.currency;
  }

  private route(method: string, path: string, options: { body?: unknown; query?: Record<string, unknown> }): unknown {
    const app = `/androidpublisher/v3/applications/${encodeURIComponent(OT_PKG)}`;
    if (!path.startsWith(app)) throw httpError(404, `No app at ${path}`);
    const rest = path.slice(app.length);
    if (rest === '/pricing:convertRegionPrices' && method === 'POST') return this.convert();
    const product = `/oneTimeProducts/${encodeURIComponent(OT_PRODUCT)}`;
    if (rest === product && method === 'GET') return structuredClone(this.product);
    if (rest.startsWith('/oneTimeProducts/') && !rest.startsWith(product)) throw httpError(404, 'One-time product not found');
    const match = /^\/oneTimeProducts\/[^/]+\/purchaseOptions\/([^/]+)\/offers(?:\/([^/:]+))?(?::(activate|deactivate|batchUpdate|batchDelete))?$/.exec(rest);
    if (!match) throw httpError(404, `Unknown path ${rest}`);
    const option = decodeURIComponent(match[1]);
    if (option !== OT_OPTION && option !== '-') throw httpError(404, `Purchase option ${option} not found`);
    const offerId = match[2] ? decodeURIComponent(match[2]) : undefined;
    const action = match[3];
    if (!offerId && method === 'GET') return { oneTimeProductOffers: [...this.offers.values()].map((o) => structuredClone(o)) };
    if (!offerId && action === 'batchUpdate') return this.batchUpdate(options.body as { requests: Array<Record<string, unknown>> });
    if (!offerId && action === 'batchDelete') return this.batchDelete(options.body as { requests: Array<{ offerId: string }> });
    if (offerId && (action === 'activate' || action === 'deactivate')) {
      const existing = this.offers.get(offerId);
      if (!existing) throw httpError(404, `Offer ${offerId} not found`);
      if (action === 'activate' && existing.state === 'ACTIVE') throw httpError(400, 'Offer is already active');
      if (action === 'deactivate' && existing.state !== 'ACTIVE') throw httpError(400, 'Only active offers can be deactivated');
      existing.state = action === 'activate' ? 'ACTIVE' : 'INACTIVE';
      return structuredClone(existing);
    }
    throw httpError(405, `${method} ${rest}`);
  }

  private convert() {
    const converted: Record<string, unknown> = {};
    for (const [region, r] of Object.entries({ ...FX, ...this.extraRegions })) {
      converted[region] = { regionCode: region, price: otMoney(r.currency, (r.perUsd * 100).toFixed(2)), taxAmount: otMoney(r.currency, '0') };
    }
    return { convertedRegionPrices: converted, regionVersion: { version: this.regionsVersion } };
  }

  private validate(body: Record<string, unknown>, version: unknown): void {
    const configs = (body.regionalPricingAndAvailabilityConfigs as Array<Record<string, unknown>>) ?? [];
    if (configs.length === 0) throw httpError(400, 'regionalPricingAndAvailabilityConfigs must not be empty');
    for (const config of configs) {
      const priced = config.absoluteDiscount as Money | undefined;
      const expected = this.liveCurrency(config.regionCode as string);
      if (priced && expected && priced.currencyCode !== expected) {
        throw httpError(400, `Invalid currency for region code ${config.regionCode} at the specified regions version ${String(version)}. Expected ${expected} but got ${priced.currencyCode}.`);
      }
    }
  }

  private batchUpdate(body: { requests: Array<Record<string, unknown>> }) {
    const out: Resource[] = [];
    for (const request of body.requests) {
      const version = (request.regionsVersion as { version?: string } | undefined)?.version;
      if (!version) throw httpError(400, 'regionsVersion is required');
      const offer = request.oneTimeProductOffer as Record<string, unknown>;
      const existing = this.offers.get(offer.offerId as string);
      if (!existing) {
        if (request.allowMissing !== true) throw httpError(404, `Offer ${String(offer.offerId)} not found`);
        this.validate(offer, version);
        const created = { ...structuredClone(offer), state: 'DRAFT', regionsVersion: { version } } as unknown as Resource;
        this.offers.set(created.offerId, created);
        out.push(structuredClone(created));
        continue;
      }
      const mask = String(request.updateMask ?? '').split(',').filter(Boolean);
      if (mask.length === 0) throw httpError(400, 'updateMask is required');
      const next = structuredClone(existing);
      for (const field of mask) {
        if (offer[field] === undefined) delete next[field];
        else next[field] = structuredClone(offer[field]);
      }
      this.validate(next, version);
      next.regionsVersion = { version };
      this.offers.set(next.offerId, next);
      out.push(structuredClone(next));
    }
    return { oneTimeProductOffers: out };
  }

  private batchDelete(body: { requests: Array<{ offerId: string }> }) {
    for (const { offerId } of body.requests) {
      const existing = this.offers.get(offerId);
      if (!existing) throw httpError(404, `Offer ${offerId} not found`);
      if (existing.state !== 'DRAFT') throw httpError(400, 'Only draft offers can be deleted');
      this.offers.delete(offerId);
    }
    return {};
  }
}

/** A discounted offer as Play returns it: 1 USD / 0.80 GBP / 0.90 EUR off, ACTIVE, ending 2027-01-31 */
export function discountedOfferResource(state = 'ACTIVE'): Record<string, unknown> {
  return {
    offerId: 'winter-sale',
    state,
    regionsVersion: { version: '2025/03' },
    discountedOffer: { endTime: '2027-01-31T00:00:00Z' },
    regionalPricingAndAvailabilityConfigs: [
      { regionCode: 'DE', availability: 'AVAILABLE', absoluteDiscount: otMoney('EUR', '0.9') },
      { regionCode: 'GB', availability: 'AVAILABLE', absoluteDiscount: otMoney('GBP', '0.8') },
      { regionCode: 'US', availability: 'AVAILABLE', absoluteDiscount: otMoney('USD', '1') },
    ],
  };
}
