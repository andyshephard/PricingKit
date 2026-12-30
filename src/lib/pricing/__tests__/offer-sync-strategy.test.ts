// Sync rules priced by a strategy (PRI-257): re-derived on each sync and
// checked against the projected base prices, App Store and Google Play.
import { describe, it, expect } from 'vitest';
import {
  parseOfferRules,
  planOfferSync,
  planPlayOfferSync,
  playRuleKey,
  playRuleTargets,
  type OfferRule,
  type PlayOfferState,
  type ProductPriceState,
  type StoreOffer,
} from '..';

const now = '2030-01-01T00:00:00Z';

describe('offer rules with strategy pricing', () => {
  it('parse for both stores, with the spec strategy checks; percent and fixed take an optional rounding', () => {
    const product = { platform: 'apple', type: 'subscription', id: '9400000001' };
    const rules = (pricing: unknown, app: unknown = { bundleId: 'com.example.app' }, p: unknown = product, kind = 'apple.promo') =>
      ({ kind: 'pricingkit.offerRules', schemaVersion: 1, app, offers: [{ product: p, kind, key: 'k', pricing, syncWithBase: true }] });
    const strategy = { type: 'strategy', strategy: 'ppp', base: { territory: 'GB', amount: '24.99' } };
    expect(parseOfferRules(rules(strategy)).offers[0].pricing).toEqual(strategy);
    expect(parseOfferRules(rules({ type: 'percentOfCurrent', percent: '50', snap: 'nearest', rounding: 'nearest-99' })).offers[0].pricing).toMatchObject({ rounding: 'nearest-99' });
    const play = { platform: 'google', type: 'subscription', productId: 'pro', basePlanId: 'annual' };
    expect(parseOfferRules(rules(strategy, { packageName: 'com.example.app' }, play, 'play.offer')).offers[0].pricing).toEqual(strategy);
    expect(parseOfferRules(rules({ type: 'fixed', prices: { US: '9.5' }, rounding: 'round-up' }, { packageName: 'com.example.app' }, play, 'play.offer')).offers[0].pricing).toMatchObject({ rounding: 'round-up' });
    expect(() => parseOfferRules(rules({ ...strategy, strategy: 'custom' }))).toThrow(/custom strategy needs "multipliers"/);
    expect(() => parseOfferRules(rules({ type: 'fixed', prices: { US: '9.99' } }))).toThrow(/percentOfCurrent or strategy/);
  });
});

describe('App Store sync with a strategy rule', () => {
  const app = { bundleId: 'com.example.app' };
  const product = { platform: 'apple' as const, type: 'subscription' as const, id: '9400000001' };
  const price = (currency: string, amount: string, id: string) => ({ currency, amount, pricePointId: id });
  const base: ProductPriceState = {
    product,
    capturedAt: now,
    territories: {
      US: { territory: 'US', currency: 'USD', current: price('USD', '59.99', 'us-5999') },
      GB: { territory: 'GB', currency: 'GBP', current: price('GBP', '49.99', 'gb-4999') },
      XX: { territory: 'XX', currency: 'XXX', current: price('XXX', '90', 'xx-90') },
    },
  };
  const ladder = (currency: string, prefix: string, points: string[]) => ({ currency, points: points.map((p) => ({ id: `${prefix}-${p.replace('.', '')}`, customerPrice: p })) });
  const ladders = { US: ladder('USD', 'us', ['29.99', '34.99', '59.99']), GB: ladder('GBP', 'gb', ['24.99', '27.99', '49.99']), XX: ladder('XXX', 'xx', ['40', '90']) };
  const offer = (prices: Record<string, [string, string, string]>): StoreOffer => ({
    kind: 'apple.promo',
    storeId: 'promo-1',
    key: 'example_strategy',
    name: 'example_strategy',
    mode: 'PAY_UP_FRONT',
    duration: 'P1Y',
    periods: 1,
    prices: Object.fromEntries(Object.entries(prices).map(([t, [c, a, id]]) => [t, price(c, a, id)])),
  });
  const rule = (amount: string): OfferRule => ({
    product,
    kind: 'apple.promo',
    key: 'example_strategy',
    pricing: { type: 'strategy', strategy: 'direct', base: { territory: 'GB', amount }, exchangeRates: { GBP: '0.8' } },
    syncWithBase: true,
  });
  const sync = (r: OfferRule, o: StoreOffer) => planOfferSync({ app, rules: [r], products: [{ product, billingPeriod: 'P1Y', base, ladders, offers: [o] }], createdAt: now, id: 'sync' });

  it('is in step when the offer already has the strategy prices', () => {
    // GB 24.99; US 24.99 / 0.8 = 31.24 -> 29.99
    const plan = sync(rule('24.99'), offer({ US: ['USD', '29.99', 'us-2999'], GB: ['GBP', '24.99', 'gb-2499'] }));
    expect(plan.changeSet.ops).toEqual([]);
    expect(plan.manualActions).toEqual([]);
    expect(plan.entries[0].strategy?.strategy).toBe('direct');
    // XXX has no rate in the rule: the fallback table is named too
    expect(plan.entries[0].strategy?.referenceData).toEqual(['exchangeRates', 'fallbackExchangeRates']);
  });

  it('re-prices the promo when the strategy gives other prices, with a note naming the strategy', () => {
    // GB 27.99; US 27.99 / 0.8 = 34.99
    const plan = sync(rule('27.99'), offer({ US: ['USD', '29.99', 'us-2999'], GB: ['GBP', '24.99', 'gb-2499'] }));
    expect(plan.entries[0].action).toBe('updatePrices');
    expect(plan.entries[0].changes.map((c) => `${c.territory} ${c.after.amount}`)).toEqual(['GB 27.99', 'US 34.99']);
    const op = plan.changeSet.ops[0] as { note: string };
    expect(op.note).toMatch(/^sync: the direct strategy from GB 27\.99/);
  });

  it('lists a territory the strategy cannot price as a manual action, never in step', () => {
    const plan = sync(rule('24.99'), offer({ US: ['USD', '29.99', 'us-2999'], GB: ['GBP', '24.99', 'gb-2499'], XX: ['XXX', '40', 'xx-40'] }));
    expect(plan.manualActions).toEqual([expect.objectContaining({ code: 'RULE_NOT_APPLICABLE', territories: ['XX'] })]);
  });
});

describe('Google Play sync with a strategy rule', () => {
  const app = { packageName: 'com.example.app' };
  const product = { platform: 'google' as const, type: 'subscription' as const, productId: 'com.example.pro', basePlanId: 'annual' };
  const base: ProductPriceState = {
    product,
    capturedAt: now,
    territories: {
      US: { territory: 'US', currency: 'USD', current: { currency: 'USD', amount: '59.99' } },
      GB: { territory: 'GB', currency: 'GBP', current: { currency: 'GBP', amount: '49.99' } },
    },
  };
  const state: PlayOfferState = {
    kind: 'play.offer',
    key: 'annual-strategy',
    state: 'ACTIVE',
    phases: [{ duration: 'P1Y', recurrenceCount: 1, regions: { US: { type: 'price', currency: 'USD', amount: '29.99' }, GB: { type: 'price', currency: 'GBP', amount: '24.99' } } }],
    targeting: { type: 'developerDetermined' },
    tags: [],
    regions: { US: { newSubscriberAvailability: true }, GB: { newSubscriberAvailability: true } },
  };
  const stored: StoreOffer = { kind: 'play.offer', storeId: 'com.example.pro/annual/annual-strategy', key: 'annual-strategy', mode: null, duration: null, prices: {}, play: { productId: 'com.example.pro', basePlanId: 'annual', offer: state } };
  const rule: OfferRule = {
    product,
    kind: 'play.offer',
    key: 'annual-strategy',
    pricing: { type: 'strategy', strategy: 'direct', base: { territory: 'GB', amount: '27.99' }, exchangeRates: { GBP: '0.8' } },
    syncWithBase: true,
  };
  const products = [{ product, billingPeriod: 'P1Y', base, offers: [stored] }];

  it('asks Play for the strategy targets and patches the offer to the prices Play gives', () => {
    const targets = playRuleTargets([rule], products, undefined, undefined, new Date(now));
    // Play default rounding nearest-99: GB 27.99; US 27.99 / 0.8 = 34.99
    expect(targets).toEqual([expect.objectContaining({ targets: { GB: { currency: 'GBP', amount: '27.99' }, US: { currency: 'USD', amount: '34.99' } } })]);
    const plan = planPlayOfferSync({
      app,
      rules: [rule],
      products,
      snaps: { [playRuleKey(rule)]: { resolved: targets[0].targets, unresolved: {} } },
      regionsVersion: '2025/03',
      createdAt: now,
    });
    const entry = plan.entries[0];
    expect(entry.strategy).toMatchObject({ strategy: 'direct', referenceData: ['exchangeRates'] });
    expect(entry.action).toBe('updatePrices');
    const after = (plan.changeSet.ops[0] as { after: PlayOfferState }).after;
    expect(after.phases[0].regions).toEqual({ GB: { type: 'price', currency: 'GBP', amount: '27.99' }, US: { type: 'price', currency: 'USD', amount: '34.99' } });
    expect((plan.changeSet.ops[0] as { note: string }).note).toMatch(/^sync: the direct strategy from GB 27\.99/);
  });
});
