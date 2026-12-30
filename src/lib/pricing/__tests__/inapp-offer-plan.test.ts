// Planning offers on in-app purchases (pure): Play absolute discounts from
// percent / fixed targets with the PRI-190 range rules and currency moves,
// App Store snapping to the in-app purchase's ladder, op choice against
// existing offers, and the offer plan spec's inAppOffers list.
import { describe, it, expect } from 'vitest';
import {
  parseChangeSet,
  parseOfferPlanSpec,
  planInAppOfferChanges,
  planOfferChanges,
  serializeChangeSet,
  withInAppOffers,
  type AppleIapOfferCodeState,
  type InAppOfferPlanInput,
  type InAppOfferSpec,
  type PlayOneTimeOfferState,
  type PriceLadder,
  type ProductPriceState,
  type ProductRef,
  type StoreOffer,
} from '@/lib/pricing';

const NOW = '2026-12-30T00:00:00.000Z';
const playProduct: ProductRef = { platform: 'google', type: 'inapp', productId: 'coins_100', purchaseOptionId: 'buy' };
const appleProduct: ProductRef = { platform: 'apple', type: 'inapp', id: '6400000001', productId: 'com.example.app.coins100' };

function state(product: ProductRef, prices: Record<string, [currency: string, amount: string, live?: string]>): ProductPriceState {
  return {
    product,
    capturedAt: NOW,
    territories: Object.fromEntries(Object.entries(prices).map(([t, [currency, amount, live]]) => [t, { territory: t, currency: live ?? currency, current: { currency, amount } }])),
  };
}

const playSpec = (pricing: InAppOfferSpec['pricing'], extra: Partial<InAppOfferSpec> = {}): InAppOfferSpec => ({
  id: 'winter-sale',
  kind: 'play.oneTimeOffer',
  product: 'coins_100',
  pricing,
  territories: 'all',
  ...extra,
});

function playInput(spec: InAppOfferSpec, base: ProductPriceState, existing: StoreOffer[] = []): InAppOfferPlanInput {
  return { spec, product: playProduct, base, existing, regionsVersion: '2025/03' };
}

function playOffer(offer: PlayOneTimeOfferState): StoreOffer {
  return { kind: 'play.oneTimeOffer', storeId: offer.key, key: offer.key, mode: null, duration: null, prices: {}, inApp: { productId: 'coins_100', purchaseOptionId: 'buy', offer } };
}

const half = { type: 'percentOfCurrent' as const, percent: '50', basis: 'perPeriod' as const, snap: 'floor' as const };

describe('Google Play one-time product offers', () => {
  it('turns 50% of each region price into an exact amount off, rounded down to the currency', () => {
    const part = planInAppOfferChanges([playInput(playSpec(half), state(playProduct, { US: ['USD', '1.99'], DE: ['EUR', '2.49'], JP: ['JPY', '250'] }))], { now: NOW });
    const [entry] = part.entries;
    expect(entry.action).toBe('create');
    expect((entry.after as PlayOneTimeOfferState).regions).toEqual({
      DE: { availability: 'AVAILABLE', price: { type: 'absoluteDiscount', currency: 'EUR', amount: '1.25' } },
      JP: { availability: 'AVAILABLE', price: { type: 'absoluteDiscount', currency: 'JPY', amount: '125' } },
      US: { availability: 'AVAILABLE', price: { type: 'absoluteDiscount', currency: 'USD', amount: '1' } },
    });
    expect(entry.rows.find((r) => r.territory === 'US')).toMatchObject({ currentPrice: '1.99', target: '0.99', offerPrice: '0.99', discount: '1' });
    expect(part.ops[0]).toMatchObject({ kind: 'createOffer', regionsVersion: '2025/03', after: { state: 'ACTIVE', tags: [] } });

    // The plan is a valid v4 change set that survives a round trip
    const { changeSet } = withInAppOffers(planOfferChanges({ app: { packageName: 'com.example.app' }, inputs: [], createdAt: NOW }), part);
    expect(parseChangeSet(serializeChangeSet(changeSet)).ops).toHaveLength(1);
    expect(entry.opId).toBe('op-0001');
  });

  it('PRI-190: raises a target below Play\'s minimum, never skips; a target not below the price takes one minor unit under it', () => {
    const part = planInAppOfferChanges(
      [playInput(playSpec({ type: 'fixed', prices: { US: '0.01', GB: '5', JP: '3' } }), state(playProduct, { US: ['USD', '1.99'], GB: ['GBP', '1.79'], JP: ['JPY', '250'] }))],
      { now: NOW }
    );
    const [entry] = part.entries;
    const regions = (entry.after as PlayOneTimeOfferState).regions;
    expect(regions.US.price).toEqual({ type: 'absoluteDiscount', currency: 'USD', amount: '1.94' }); // raised to 0.05
    expect(regions.GB.price).toEqual({ type: 'absoluteDiscount', currency: 'GBP', amount: '0.01' }); // 1.78
    expect(regions.JP.price).toEqual({ type: 'absoluteDiscount', currency: 'JPY', amount: '243' }); // raised to 7
    expect(entry.rows.find((r) => r.territory === 'US')?.flags).toEqual(['RAISED_TO_STORE_MINIMUM']);
    expect(entry.rows.find((r) => r.territory === 'GB')?.flags).toEqual(['NOT_BELOW_CURRENT']);
    expect(part.skipped).toEqual([]);
    expect(part.warnings.map((w) => w.message).join('\n')).toMatch(/US: .*minimum of USD 0\.05/);
  });

  it('with no room between the minimum and the price, offers the region at the purchase option price, with a warning', () => {
    const part = planInAppOfferChanges([playInput(playSpec({ type: 'fixed', prices: { US: '0.01' } }), state(playProduct, { US: ['USD', '0.05'] }))], { now: NOW });
    expect((part.entries[0].after as PlayOneTimeOfferState).regions.US.price).toEqual({ type: 'noOverride' });
    expect(part.entries[0].warnings.join()).toMatch(/no discount/);
  });

  it('converts a region whose billing currency moved before taking the percentage (built-in rates), and says so', () => {
    const part = planInAppOfferChanges([playInput(playSpec(half), state(playProduct, { AR: ['ARS', '2999', 'USD'] }))], { now: NOW });
    const row = part.entries[0].rows[0];
    expect(row).toMatchObject({ currency: 'USD', currentPrice: '2.06', target: '1.03', discount: '1.03' });
    expect(row.flags).toContain('CONVERTED');
    expect(part.entries[0].warnings.join()).toMatch(/AR: billing now in USD \(was ARS 2999\)/);
  });

  it('a fixed price or amount off for a moved region is read in the old currency and converted, checked against its minor unit', () => {
    const moved = state(playProduct, { AR: ['ARS', '2999', 'USD'] });
    const fixed = planInAppOfferChanges([playInput(playSpec({ type: 'fixed', prices: { AR: '1500' } }), moved)], { now: NOW });
    const row = fixed.entries[0].rows[0];
    expect(row).toMatchObject({ currency: 'USD', currentPrice: '2.06', target: '1.03', offerPrice: '1.03', discount: '1.03' });
    expect(row.flags).toEqual(expect.arrayContaining(['CONVERTED', 'CURRENCY_CONVERTED']));
    expect(row.flags).not.toContain('NOT_BELOW_CURRENT');
    expect(fixed.entries[0].warnings.join()).toMatch(/AR: the spec's price converted ARS 1500 to USD .*rounded to USD 1\.03/);

    const abs = planInAppOfferChanges([playInput(playSpec({ type: 'play.absoluteDiscount', amounts: { AR: '1000' } }), moved)], { now: NOW });
    expect((abs.entries[0].after as PlayOneTimeOfferState).regions.AR.price).toEqual({ type: 'absoluteDiscount', currency: 'USD', amount: '0.69' });
    expect(abs.entries[0].rows[0].flags).toContain('CURRENCY_CONVERTED');

    // ARS has 2 decimals: an amount with 3 is refused in ARS terms, not judged against USD
    const precise = planInAppOfferChanges([playInput(playSpec({ type: 'fixed', prices: { AR: '1500.001' } }), moved)], { now: NOW });
    expect(precise.skipped[0]).toMatchObject({ territory: 'AR', reason: 'INVALID_TARGET' });
    expect(precise.skipped[0].detail).toMatch(/ARS allows/);
  });

  it('play.absoluteDiscount and play.relativeDiscount are raw inputs; a discount bigger than allowed takes less off', () => {
    const abs = planInAppOfferChanges([playInput(playSpec({ type: 'play.absoluteDiscount', amounts: { US: '1.99' } }), state(playProduct, { US: ['USD', '1.99'] }))], { now: NOW });
    expect((abs.entries[0].after as PlayOneTimeOfferState).regions.US.price).toEqual({ type: 'absoluteDiscount', currency: 'USD', amount: '1.94' });
    const rel = planInAppOfferChanges([playInput(playSpec({ type: 'play.relativeDiscount', fraction: '0.3' }), state(playProduct, { US: ['USD', '1.99'] }))], { now: NOW });
    expect((rel.entries[0].after as PlayOneTimeOfferState).regions.US.price).toEqual({ type: 'relativeDiscount', fraction: '0.3' });
    expect(rel.entries[0].rows[0].offerPrice).toBe('1.39');
  });

  it('existing offers: same content is nothing to do, a draft is activated, a change keeps other regions and the state', () => {
    const base = state(playProduct, { US: ['USD', '1.99'], DE: ['EUR', '2.49'] });
    const first = planInAppOfferChanges([playInput(playSpec(half), base)], { now: NOW }).entries[0].after as PlayOneTimeOfferState;

    const same = planInAppOfferChanges([playInput(playSpec(half), base, [playOffer(first)])], { now: NOW });
    expect(same.entries[0].action).toBe('none');
    expect(same.ops).toEqual([]);
    expect(same.skipped.map((s) => s.reason)).toEqual(['ALREADY_AT_TARGET', 'ALREADY_AT_TARGET']);

    const draft = planInAppOfferChanges([playInput(playSpec(half), base, [playOffer({ ...first, state: 'DRAFT' })])], { now: NOW });
    expect(draft.ops[0]).toMatchObject({ kind: 'activateOffer', before: { state: 'DRAFT' }, after: { state: 'ACTIVE' } });

    const withGb = { ...first, state: 'INACTIVE' as const, regions: { ...first.regions, GB: { availability: 'AVAILABLE' as const, price: { type: 'relativeDiscount' as const, fraction: '0.2' } } } };
    const usOnly = planInAppOfferChanges([playInput(playSpec({ ...half, percent: '40' }, { territories: ['US'] }), base, [playOffer(withGb)])], { now: NOW });
    expect(usOnly.ops[0]).toMatchObject({ kind: 'updateOffer', after: { state: 'INACTIVE' } });
    const after = usOnly.ops[0].after as PlayOneTimeOfferState;
    expect(Object.keys(after.regions)).toEqual(['DE', 'GB', 'US']);
    expect(after.regions.US.price).toEqual({ type: 'absoluteDiscount', currency: 'USD', amount: '1.2' });
    expect(usOnly.entries[0].warnings.join()).toMatch(/leaves it INACTIVE/);
  });

  it('re-pricing keeps a region NO_LONGER_AVAILABLE (never forced back on); added regions are AVAILABLE', () => {
    const base = state(playProduct, { US: ['USD', '1.99'], DE: ['EUR', '2.49'] });
    const existing: PlayOneTimeOfferState = {
      kind: 'play.oneTimeOffer',
      key: 'winter-sale',
      state: 'ACTIVE',
      tags: [],
      regions: { US: { availability: 'NO_LONGER_AVAILABLE', price: { type: 'absoluteDiscount', currency: 'USD', amount: '0.5' } } },
    };
    const part = planInAppOfferChanges([playInput(playSpec(half), base, [playOffer(existing)])], { now: NOW });
    const after = part.ops[0].after as PlayOneTimeOfferState;
    expect(after.regions.US).toEqual({ availability: 'NO_LONGER_AVAILABLE', price: { type: 'absoluteDiscount', currency: 'USD', amount: '1' } });
    expect(after.regions.DE.availability).toBe('AVAILABLE');
  });

  it('refuses removing tags without allowTagRemoval, an end time already past, and keeping an old-currency region', () => {
    const base = state(playProduct, { US: ['USD', '1.99'] });
    const tagged = { ...(planInAppOfferChanges([playInput(playSpec(half), base)], { now: NOW }).entries[0].after as PlayOneTimeOfferState), tags: ['vip'] };
    const tags = planInAppOfferChanges([playInput(playSpec(half, { play: { tags: [] } }), base, [playOffer(tagged)])], { now: NOW });
    expect(tags.entries[0].refusals[0].code).toBe('TAG_REMOVAL');
    const past = planInAppOfferChanges([playInput(playSpec(half, { play: { endTime: '2026-01-01T00:00:00Z' } }), base)], { now: NOW });
    expect(past.entries[0].refusals[0].code).toBe('INVALID_SCHEDULE');
    const moved = { ...tagged, tags: [], regions: { ...tagged.regions, AR: { availability: 'AVAILABLE' as const, price: { type: 'absoluteDiscount' as const, currency: 'ARS', amount: '500' } } } };
    const stale = planInAppOfferChanges([playInput(playSpec(half, { territories: ['US'] }), state(playProduct, { US: ['USD', '1.99'], AR: ['ARS', '2999', 'USD'] }), [playOffer(moved)])], { now: NOW });
    expect(stale.entries[0].refusals[0]).toMatchObject({ code: 'REGION_CURRENCY_CHANGED' });
    expect(stale.ops).toEqual([]);
  });
});

// ---------------------------------------------------------------------------

const appleSpec = (pricing: InAppOfferSpec['pricing']): InAppOfferSpec => ({
  id: 'HALFCOINS',
  kind: 'apple.iapOfferCode',
  product: 'com.example.app.coins100',
  pricing,
  territories: 'all',
  apple: { eligibilities: ['NON_SPENDER', 'CHURNED_SPENDER'] },
});
const ladders: Record<string, PriceLadder> = {
  US: { currency: 'USD', points: ['0.49', '0.99', '1.99'].map((p) => ({ id: `pp-US-${p}`, customerPrice: p })) },
  GB: { currency: 'GBP', points: ['0.49', '0.89', '1.79'].map((p) => ({ id: `pp-GB-${p}`, customerPrice: p })) },
};
const appleBase = state(appleProduct, { US: ['USD', '1.99'], GB: ['GBP', '1.79'] });
const appleInput = (spec: InAppOfferSpec, existing: StoreOffer[] = []): InAppOfferPlanInput => ({ spec, product: appleProduct, base: appleBase, existing, ladders });
const appleOffer = (offer: AppleIapOfferCodeState): StoreOffer => ({ kind: 'apple.iapOfferCode', storeId: 'code-1', key: offer.key, mode: null, duration: null, prices: offer.prices, inApp: { productId: appleProduct.platform === 'apple' ? appleProduct.id : '', offer } });

describe('App Store in-app purchase offer codes', () => {
  it("snaps 50% of each territory's price to the in-app purchase's own price points", () => {
    const part = planInAppOfferChanges([appleInput(appleSpec(half))], { now: NOW });
    const after = part.entries[0].after as AppleIapOfferCodeState;
    expect(after).toEqual({
      kind: 'apple.iapOfferCode',
      key: 'HALFCOINS',
      eligibilities: ['CHURNED_SPENDER', 'NON_SPENDER'],
      active: true,
      prices: { GB: { currency: 'GBP', amount: '0.89', pricePointId: 'pp-GB-0.89' }, US: { currency: 'USD', amount: '0.99', pricePointId: 'pp-US-0.99' } },
    });
    expect(part.ops[0]).toMatchObject({ kind: 'createOffer', platform: 'apple' });
    expect(part.ops[0]).not.toHaveProperty('regionsVersion');
  });

  it('fixed prices: the nearest price point with a warning, never above the current price', () => {
    const part = planInAppOfferChanges([appleInput(appleSpec({ type: 'fixed', prices: { US: '0.95', GB: '2.50' } }))], { now: NOW });
    const after = part.entries[0].after as AppleIapOfferCodeState;
    expect(after.prices.US.amount).toBe('0.99');
    expect(after.prices.GB.amount).toBe('0.89');
    expect(part.entries[0].rows.map((r) => [r.territory, r.flags])).toEqual([
      ['GB', ['NEAREST_PRICE_POINT', 'NOT_BELOW_CURRENT']],
      ['US', ['NEAREST_PRICE_POINT']],
    ]);
  });

  it("an existing code with other prices can't change (PRICES_IMMUTABLE); an inactive identical one is activated", () => {
    const created = planInAppOfferChanges([appleInput(appleSpec(half))], { now: NOW }).entries[0].after as AppleIapOfferCodeState;
    const other = planInAppOfferChanges([appleInput(appleSpec({ ...half, percent: '25' }), [appleOffer(created)])], { now: NOW });
    expect(other.entries[0].refusals[0].code).toBe('PRICES_IMMUTABLE');
    const inactive = planInAppOfferChanges([appleInput(appleSpec(half), [appleOffer({ ...created, active: false })])], { now: NOW });
    expect(inactive.ops[0]).toMatchObject({ kind: 'activateOffer', after: { active: true } });
  });
});

describe('the offer plan spec', () => {
  it('accepts inAppOffers alone, and refuses free, a duration basis, Play pricing on the App Store and another store', () => {
    const spec = parseOfferPlanSpec({ kind: 'pricingkit.offerPlanSpec', schemaVersion: 1, app: { packageName: 'com.example.app' }, inAppOffers: [playSpec(half)] });
    expect(spec.offers).toEqual([]);
    expect(spec.inAppOffers?.[0].territories).toBe('all');
    expect(() => parseOfferPlanSpec({ kind: 'pricingkit.offerPlanSpec', schemaVersion: 1, app: { packageName: 'com.example.app' } })).toThrow(/at least one offer/);
    const bad = () =>
      parseOfferPlanSpec({
        kind: 'pricingkit.offerPlanSpec',
        schemaVersion: 1,
        app: { bundleId: 'com.example.app' },
        inAppOffers: [
          { ...appleSpec({ type: 'free' }) },
          { ...appleSpec({ ...half, basis: 'totalOverDuration' }), id: 'B' },
          { ...appleSpec({ type: 'play.relativeDiscount', fraction: '0.5' }), id: 'C' },
          playSpec(half),
          { ...appleSpec(half), id: 'D', apple: undefined },
        ],
      });
    expect(bad).toThrow(/inAppOffers\.0: pricing: free/);
    expect(bad).toThrow(/inAppOffers\.1: .*basis perPeriod/);
    expect(bad).toThrow(/inAppOffers\.2: .*Google Play-only/);
    expect(bad).toThrow(/inAppOffers\.3: .*Google Play app/);
    expect(bad).toThrow(/inAppOffers\.4: apple\.eligibilities is required/);
    const longFraction = () =>
      parseOfferPlanSpec({ kind: 'pricingkit.offerPlanSpec', schemaVersion: 1, app: { packageName: 'com.example.app' }, inAppOffers: [playSpec({ type: 'play.relativeDiscount', fraction: '0.12345' })] });
    expect(longFraction).toThrow(/at most 4 decimal places/);
  });

  it('numbers in-app ops after subscription offer ops in one change set', () => {
    const inApp = planInAppOfferChanges([playInput(playSpec(half), state(playProduct, { US: ['USD', '1.99'] }))], { now: NOW });
    const plan = withInAppOffers(planOfferChanges({ app: { packageName: 'com.example.app' }, inputs: [], createdAt: NOW }), inApp);
    expect(plan.changeSet.ops.map((o) => o.id)).toEqual(['op-0001']);
    expect(plan.inAppEntries?.[0].opId).toBe('op-0001');
    expect(plan.changeSet.warnings).toBeUndefined();
  });
});

describe('in-app purchase offers: strategy pricing and rounding (PRI-257)', () => {
  const direct = { type: 'strategy' as const, strategy: 'direct' as const, base: { territory: 'US', amount: '0.99' }, exchangeRates: { GBP: '0.8' }, rounding: 'none' as const };

  it('Google Play: strategy targets become exact amounts off, with the preview and the plan warnings', () => {
    const part = planInAppOfferChanges(
      [{ ...playInput(playSpec(direct, { territories: ['GB', 'US'] }), state(playProduct, { US: ['USD', '1.99'], GB: ['GBP', '1.79'] })), now: new Date(NOW) }],
      { now: NOW }
    );
    const [entry] = part.entries;
    expect(entry.action).toBe('create');
    expect((entry.after as PlayOneTimeOfferState).regions).toEqual({
      GB: { availability: 'AVAILABLE', price: { type: 'absoluteDiscount', currency: 'GBP', amount: '1' } }, // 0.99 x 0.8 = 0.79
      US: { availability: 'AVAILABLE', price: { type: 'absoluteDiscount', currency: 'USD', amount: '1' } },
    });
    expect(entry.strategy).toMatchObject({ strategy: 'direct', base: { territory: 'US', amount: '0.99' } });
    expect(entry.strategy?.territories?.GB).toBeDefined();
    expect(entry.warnings.join('\n')).toMatch(/Priced by the direct strategy from US 0\.99/);
  });

  it('Google Play: rounding on percentOfCurrent and fixed sets the price ending before the amount off is worked out', () => {
    const base = state(playProduct, { US: ['USD', '9.99'] });
    const percent = planInAppOfferChanges([playInput(playSpec({ ...half, percent: '33', rounding: 'nearest-99' }), base)], { now: NOW });
    expect(percent.entries[0].rows[0]).toMatchObject({ target: '2.99', discount: '7' }); // 3.2967 -> 2.99
    const unrounded = planInAppOfferChanges([playInput(playSpec({ ...half, percent: '33' }), base)], { now: NOW });
    expect(unrounded.entries[0].rows[0]).toMatchObject({ target: '3.29' }); // floor, as before
    const fixed = planInAppOfferChanges([playInput(playSpec({ type: 'fixed', prices: { US: '4.5' }, rounding: 'round-up' }), base)], { now: NOW });
    expect(fixed.entries[0].rows[0]).toMatchObject({ target: '4.99', discount: '5' });
  });

  it('Google Play: the x9 roundings set an ending in 9 before the amount off (PRI-261)', () => {
    const base = state(playProduct, { US: ['USD', '9.99'] });
    // 9.99 x 0.42345 = 4.2302...
    const nearest = planInAppOfferChanges([playInput(playSpec({ ...half, percent: '42.345', rounding: 'nearest-x9' }), base)], { now: NOW });
    expect(nearest.entries[0].rows[0]).toMatchObject({ target: '4.19', discount: '5.8' });
    const up = planInAppOfferChanges([playInput(playSpec({ ...half, percent: '42.345', rounding: 'round-up-x9' }), base)], { now: NOW });
    expect(up.entries[0].rows[0]).toMatchObject({ target: '4.29', discount: '5.7' });
  });

  it('App Store: strategy targets snap to the in-app purchase ladder; fixed prices take the rounding first', () => {
    const part = planInAppOfferChanges([{ ...appleInput(appleSpec(direct)), now: new Date(NOW) }], { now: NOW });
    const [entry] = part.entries;
    expect((entry.after as AppleIapOfferCodeState).prices).toMatchObject({
      GB: { currency: 'GBP', amount: '0.89', pricePointId: 'pp-GB-0.89' }, // 0.79 -> nearest point
      US: { currency: 'USD', amount: '0.99', pricePointId: 'pp-US-0.99' },
    });
    expect(entry.strategy?.derivation?.rows.map((r) => r.territory)).toEqual(['GB', 'US']);
    expect(entry.warnings.join('\n')).toMatch(/Priced by the direct strategy/);

    const fixed = planInAppOfferChanges([appleInput(appleSpec({ type: 'fixed', prices: { US: '0.5' }, rounding: 'round-up' }))], { now: NOW });
    expect((fixed.entries[0].after as AppleIapOfferCodeState).prices.US).toMatchObject({ amount: '0.99', pricePointId: 'pp-US-0.99' });
  });
});
