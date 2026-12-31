// A stateful in-memory App Store Connect for in-app purchase offer code
// tests: the app's in-app purchases (found by product ID), their price
// points, and their offer codes with prices, readable and writable through
// the endpoints the Apple client uses (appleApiRequest is mocked).
//
// ASSUMED, not confirmed against a real account (see CLAUDE.md Testing):
// inline price IDs "${...}" work for in-app purchase offer code creates as
// they do for promotional offers; a new offer code is active; an offer code
// name is unique per in-app purchase (409 otherwise); a deactivated code can
// be activated again. There is no DELETE and no price PATCH (spec 4.6.1).
import { AppleApiError } from '@/lib/apple-connect/client';
import type { RequestBudget } from '@/lib/utils/request-budget';

export const IAP_APP_ID = 'app-1';
export const IAP_ID = '6400000001';
export const IAP_SKU = 'com.example.app.coins100';

const API = 'https://api.appstoreconnect.apple.com/v1';
const CURRENCY: Record<string, string> = { USA: 'USD', GBR: 'GBP', DEU: 'EUR', JPN: 'JPY' };

interface Point {
  id: string;
  iap: string;
  alpha3: string;
  customerPrice: string;
}
interface OfferCode {
  id: string;
  iap: string;
  attributes: Record<string, unknown>;
  prices: Array<{ id: string; alpha3: string | null; pointId: string | null }>;
}
interface Call {
  method: string;
  endpoint: string;
  body?: unknown;
  apiVersion?: string;
}
interface Failure {
  method: string;
  path: RegExp;
  status: number;
  /** The write takes effect, then the error is thrown */
  afterWrite?: boolean;
}

export const iapPointId = (iap: string, alpha3: string, price: string) => `iap-pp-${iap}-${alpha3}-${price}`;

export class FakeIapOfferCodes {
  readonly iaps = new Map<string, { id: string; productId: string; base: Record<string, string> }>();
  readonly points = new Map<string, Point>();
  readonly codes: OfferCode[] = [];
  readonly calls: Call[] = [];
  /** Billing currency per alpha-3 territory (setCurrency moves one, e.g. to a currency the fallback table lacks) */
  readonly currencies: Record<string, string> = { ...CURRENCY };
  readonly failures: Failure[] = [];
  private n = 0;

  /** An in-app purchase of the app, its price points and (optional) its current manual prices by alpha-3 territory (base territory USA) */
  addInAppPurchase(id: string, productId: string, ladder: Record<string, string[]>, base: Record<string, string> = {}): this {
    this.iaps.set(id, { id, productId, base });
    for (const [alpha3, prices] of Object.entries(ladder)) {
      for (const price of prices) this.points.set(iapPointId(id, alpha3, price), { id: iapPointId(id, alpha3, price), iap: id, alpha3, customerPrice: price });
    }
    return this;
  }

  setCurrency(alpha3: string, currency: string): this {
    this.currencies[alpha3] = currency;
    return this;
  }

  /** An existing offer code; prices by alpha-3 territory -> customer price (null = no price point) */
  seed(iap: string, name: string, prices: Record<string, string | null>, attributes: Record<string, unknown> = {}): OfferCode {
    const code: OfferCode = {
      id: `code-${++this.n}`,
      iap,
      attributes: { name, customerEligibilities: ['NON_SPENDER'], active: true, productionCodeCount: 0, sandboxCodeCount: 0, ...attributes },
      prices: Object.entries(prices).map(([alpha3, price]) => ({ id: `ocp-${++this.n}`, alpha3, pointId: price === null ? null : iapPointId(iap, alpha3, price) })),
    };
    this.codes.push(code);
    return code;
  }

  failNext(method: string, path: RegExp, status: number, afterWrite = false): this {
    this.failures.push({ method, path, status, afterWrite });
    return this;
  }

  writes(): string[] {
    return this.calls.filter((c) => c.method !== 'GET').map((c) => `${c.method} ${c.endpoint}`);
  }

  private fail(method: string, endpoint: string, when: 'before' | 'after'): void {
    const i = this.failures.findIndex((f) => f.method === method && f.path.test(endpoint) && Boolean(f.afterWrite) === (when === 'after'));
    if (i < 0) return;
    const [f] = this.failures.splice(i, 1);
    throw new AppleApiError(f.status, f.status === 409 ? 'ENTITY_ERROR' : 'UNEXPECTED_ERROR', 'Error', `Injected ${f.status} on ${method} ${endpoint}`);
  }

  handle = async (_connection: unknown, endpoint: string, options: Record<string, unknown> = {}) => {
    (options.budget as RequestBudget | undefined)?.consume('apple');
    const method = (options.method as string) ?? 'GET';
    const body = options.body as Record<string, unknown> | undefined;
    const query = (options.queryParams ?? {}) as Record<string, string>;
    this.calls.push({ method, endpoint, ...(body ? { body: structuredClone(body) } : {}), ...(options.apiVersion ? { apiVersion: options.apiVersion as string } : {}) });
    this.fail(method, endpoint, 'before');
    const result = this.route(method, endpoint, body, query, options.apiVersion as string | undefined);
    this.fail(method, endpoint, 'after');
    return result;
  };

  private route(method: string, endpoint: string, body: Record<string, unknown> | undefined, query: Record<string, string>, apiVersion?: string): unknown {
    let m: RegExpMatchArray | null;
    if (method === 'GET' && endpoint === `/apps/${IAP_APP_ID}/inAppPurchasesV2`) {
      const found = [...this.iaps.values()].filter((i) => i.productId === query['filter[productId]']);
      return {
        data: found.map((i) => ({ type: 'inAppPurchases', id: i.id, attributes: { productId: i.productId, name: i.productId, inAppPurchaseType: 'CONSUMABLE', state: 'APPROVED' } })),
        links: { self: `${API}/x` },
      };
    }
    if (method === 'GET' && (m = endpoint.match(/^\/inAppPurchasePriceSchedules\/([^/]+)\/(manualPrices|automaticPrices|baseTerritory)$/))) {
      const iap = this.iaps.get(m[1]);
      if (!iap) throw new AppleApiError(404, 'NOT_FOUND', 'Not found', 'No schedule');
      if (m[2] === 'baseTerritory') return { data: { type: 'territories', id: 'USA', attributes: { currency: 'USD' } } };
      const entries = m[2] === 'manualPrices' ? Object.entries(iap.base) : [];
      return {
        data: entries.map(([alpha3, price]) => ({
          type: 'inAppPurchasePrices',
          id: `p-${iap.id}-${alpha3}`,
          attributes: { startDate: null, endDate: null },
          relationships: { territory: { data: { type: 'territories', id: alpha3 } }, inAppPurchasePricePoint: { data: { type: 'inAppPurchasePricePoints', id: iapPointId(iap.id, alpha3, price) } } },
        })),
        included: [
          ...entries.map(([alpha3, price]) => ({ type: 'inAppPurchasePricePoints', id: iapPointId(iap.id, alpha3, price), attributes: { customerPrice: price, proceeds: '0.7' } })),
          ...entries.map(([alpha3]) => ({ type: 'territories', id: alpha3, attributes: { currency: this.currencies[alpha3] } })),
        ],
        links: { self: `${API}/x` },
      };
    }
    if (method === 'GET' && (m = endpoint.match(/^\/inAppPurchases\/([^/]+)\/pricePoints$/))) {
      if (apiVersion !== 'v2') throw new AppleApiError(404, 'NOT_FOUND', 'Not found', 'pricePoints is a v2 endpoint');
      const wanted = (query['filter[territory]'] ?? '').split(',');
      const pts = [...this.points.values()].filter((p) => p.iap === m![1] && wanted.includes(p.alpha3));
      return {
        data: pts.map((p) => ({ type: 'inAppPurchasePricePoints', id: p.id, attributes: { customerPrice: p.customerPrice, proceeds: '0.7' }, relationships: { territory: { data: { type: 'territories', id: p.alpha3 } } } })),
        included: wanted.filter((t) => this.currencies[t]).map((t) => ({ type: 'territories', id: t, attributes: { currency: this.currencies[t] } })),
        links: { self: `${API}/x` },
      };
    }
    if (method === 'GET' && (m = endpoint.match(/^\/inAppPurchases\/([^/]+)\/offerCodes$/))) {
      if (apiVersion !== 'v2') throw new AppleApiError(404, 'NOT_FOUND', 'Not found', 'offerCodes is a v2 endpoint');
      if (!this.iaps.has(m[1])) throw new AppleApiError(404, 'NOT_FOUND', 'Not found', 'No in-app purchase');
      return { data: this.codes.filter((c) => c.iap === m![1]).map((c) => ({ type: 'inAppPurchaseOfferCodes', id: c.id, attributes: { ...c.attributes } })), links: { self: `${API}/x` } };
    }
    if (method === 'GET' && (m = endpoint.match(/^\/inAppPurchaseOfferCodes\/([^/]+)\/prices$/))) {
      const code = this.codes.find((c) => c.id === m![1]);
      if (!code) throw new AppleApiError(404, 'NOT_FOUND', 'Not found', 'No offer code');
      const used = [...new Set(code.prices.map((p) => p.pointId).filter((id): id is string => Boolean(id)))];
      return {
        data: code.prices.map((p) => ({
          type: 'inAppPurchaseOfferPrices',
          id: p.id,
          relationships: {
            territory: { data: p.alpha3 ? { type: 'territories', id: p.alpha3 } : null },
            pricePoint: { data: p.pointId ? { type: 'inAppPurchasePricePoints', id: p.pointId } : null },
          },
        })),
        included: [
          ...used.map((id) => ({ type: 'inAppPurchasePricePoints', id, attributes: { customerPrice: this.points.get(id)?.customerPrice, proceeds: '0.7' } })),
          ...[...new Set(code.prices.map((p) => p.alpha3).filter((t): t is string => Boolean(t)))].map((t) => ({ type: 'territories', id: t, attributes: { currency: this.currencies[t] } })),
        ],
        links: { self: `${API}/x` },
      };
    }
    if (method === 'POST' && endpoint === '/inAppPurchaseOfferCodes') {
      const data = (body as { data: { attributes: Record<string, unknown>; relationships: { inAppPurchase: { data: { id: string } }; prices: { data: Array<{ id: string }> } } } }).data;
      const iap = data.relationships.inAppPurchase.data.id;
      if (!this.iaps.has(iap)) throw new AppleApiError(404, 'NOT_FOUND', 'Not found', 'No in-app purchase');
      if (this.codes.some((c) => c.iap === iap && c.attributes.name === data.attributes.name)) {
        throw new AppleApiError(409, 'ENTITY_ERROR.ATTRIBUTE.INVALID.DUPLICATE', 'Duplicate', 'An offer code with this name already exists');
      }
      const included = ((body as { included?: unknown[] }).included ?? []) as Array<{ id: string; relationships: { territory: { data: { id: string } }; pricePoint: { data: { id: string } } } }>;
      const prices = data.relationships.prices.data.map((ref) => {
        const inc = included.find((i) => i.id === ref.id);
        if (!inc) throw new AppleApiError(409, 'ENTITY_ERROR', 'Error', `No included price ${ref.id}`);
        const point = this.points.get(inc.relationships.pricePoint.data.id);
        if (!point || point.iap !== iap || point.alpha3 !== inc.relationships.territory.data.id) {
          throw new AppleApiError(409, 'ENTITY_ERROR.RELATIONSHIP.INVALID', 'Invalid', `Price point ${inc.relationships.pricePoint.data.id} is not one of this in-app purchase's in ${inc.relationships.territory.data.id}`);
        }
        return { id: `ocp-${++this.n}`, alpha3: point.alpha3, pointId: point.id };
      });
      const code: OfferCode = {
        id: `code-${++this.n}`,
        iap,
        attributes: { name: data.attributes.name, customerEligibilities: data.attributes.customerEligibilities, active: true, productionCodeCount: 0, sandboxCodeCount: 0 },
        prices,
      };
      this.codes.push(code);
      return { data: { type: 'inAppPurchaseOfferCodes', id: code.id, attributes: { ...code.attributes } } };
    }
    if (method === 'PATCH' && (m = endpoint.match(/^\/inAppPurchaseOfferCodes\/([^/]+)$/))) {
      const code = this.codes.find((c) => c.id === m![1]);
      if (!code) throw new AppleApiError(404, 'NOT_FOUND', 'Not found', 'No offer code');
      const attributes = (body as { data: { attributes: Record<string, unknown> } }).data.attributes;
      if (Object.keys(attributes).some((k) => k !== 'active')) throw new AppleApiError(409, 'ENTITY_ERROR', 'Error', 'Only active can change');
      code.attributes.active = attributes.active;
      return { data: { type: 'inAppPurchaseOfferCodes', id: code.id, attributes: { ...code.attributes } } };
    }
    throw new AppleApiError(404, 'NOT_FOUND', 'Not found', `Fake has no route for ${method} ${endpoint}`);
  }
}
