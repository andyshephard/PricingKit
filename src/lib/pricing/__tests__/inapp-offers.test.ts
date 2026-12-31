import { describe, expect, it } from 'vitest';
import {
  CHANGESET_KIND,
  CHANGESET_SCHEMA_VERSION,
  ChangeSetValidationError,
  changeSetHash,
  parseChangeSet,
  type ChangeSet,
} from '../changeset';
import {
  changedPlayOneTimeOfferFields,
  checkInAppOfferOpRules,
  classifyInAppOfferOp,
  computeInAppOfferIdempotencyKey,
  invertInAppOfferOp,
  type AppleIapOfferCodeState,
  type InAppOfferOp,
  type InAppOfferState,
  type PlayOneTimeOfferState,
} from '../inapp-offers';
import { classifyOfferOp, checkOfferOpRules, invertOfferOp, isAppleOfferOp, isInAppOfferOp, isOfferOp, isPlayOfferOp } from '../offer-ops';
import { parseOfferSpec, type StoreOffer } from '../offers';
import type { ProductRef } from '../model';

const playProduct: ProductRef = { platform: 'google', type: 'inapp', productId: 'coins_100', purchaseOptionId: 'buy' };
const appleProduct: ProductRef = { platform: 'apple', type: 'inapp', id: '6000000001', productId: 'com.example.coins100' };

function playOffer(overrides: Partial<PlayOneTimeOfferState> = {}): PlayOneTimeOfferState {
  return {
    kind: 'play.oneTimeOffer',
    key: 'winter-sale',
    state: 'ACTIVE',
    tags: [],
    regions: {
      US: { availability: 'AVAILABLE', price: { type: 'absoluteDiscount', currency: 'USD', amount: '1' } },
      DE: { availability: 'AVAILABLE', price: { type: 'absoluteDiscount', currency: 'EUR', amount: '0.9' } },
    },
    ...overrides,
  };
}

function appleCode(overrides: Partial<AppleIapOfferCodeState> = {}): AppleIapOfferCodeState {
  return {
    kind: 'apple.iapOfferCode',
    key: 'WINTER',
    eligibilities: ['CHURNED_SPENDER', 'NON_SPENDER'],
    active: true,
    prices: {
      US: { currency: 'USD', amount: '0.99', pricePointId: 'pp-us-099' },
      GB: { currency: 'GBP', amount: '0.99', pricePointId: 'pp-gb-099' },
    },
    ...overrides,
  };
}

function op(kind: InAppOfferOp['kind'], before: InAppOfferState | null, after: InAppOfferState | null, extra: Partial<InAppOfferOp> = {}): InAppOfferOp {
  const subject = (after ?? before)!;
  const play = subject.kind === 'play.oneTimeOffer';
  const base = {
    id: extra.id ?? 'op-0001',
    kind,
    platform: play ? ('google' as const) : ('apple' as const),
    target: { product: play ? playProduct : appleProduct, offer: { kind: subject.kind, key: subject.key } },
    before,
    after,
    ...(play && (kind === 'createOffer' || kind === 'updateOffer' || kind === 'deleteOffer') ? { regionsVersion: '2025/03' } : {}),
    ...extra,
  };
  return { ...base, idempotencyKey: computeInAppOfferIdempotencyKey(base) };
}

function plan(app: ChangeSet['app'], ops: InAppOfferOp[]): unknown {
  return { schemaVersion: CHANGESET_SCHEMA_VERSION, kind: CHANGESET_KIND, id: 'plan-1', createdAt: '2026-12-30T00:00:00Z', app, ops };
}

function storeOffer(state: InAppOfferState, extra: Partial<StoreOffer> = {}): StoreOffer {
  const play = state.kind === 'play.oneTimeOffer';
  return {
    kind: state.kind,
    storeId: play ? state.key : 'iapoc-1',
    key: state.key,
    mode: null,
    duration: null,
    prices: play ? {} : { ...state.prices },
    inApp: { productId: play ? 'coins_100' : '6000000001', ...(play ? { purchaseOptionId: 'buy' } : {}), offer: state },
    ...extra,
  };
}

describe('offers on in-app purchases in a change set (schema v4)', () => {
  it('reads Play one-time product offer ops and App Store IAP offer code ops, and tells them apart from subscription offer ops', () => {
    const play = parseChangeSet(plan({ packageName: 'com.example.app' }, [op('createOffer', null, playOffer())]));
    expect(play.schemaVersion).toBe(5);
    const [p] = play.ops;
    expect(isOfferOp(p) && isInAppOfferOp(p)).toBe(true);
    expect(isOfferOp(p) && isPlayOfferOp(p)).toBe(false);

    const apple = parseChangeSet(plan({ bundleId: 'com.example.app' }, [op('createOffer', null, appleCode())]));
    const [a] = apple.ops;
    expect(isOfferOp(a) && isInAppOfferOp(a)).toBe(true);
    expect(isOfferOp(a) && isAppleOfferOp(a)).toBe(false);
    expect(changeSetHash(apple)).toMatch(/^[0-9a-f]{32}$/);
  });

  it('refuses an op on the wrong store, a non-in-app product, a bad Play offer ID, a missing regionsVersion and a mismatched key', () => {
    const wrongApp = () => parseChangeSet(plan({ bundleId: 'com.example.app' }, [op('createOffer', null, playOffer())]));
    expect(wrongApp).toThrow(/Google Play offer op in a change set for an apple app/);

    const subscription = op('createOffer', null, playOffer());
    const onBasePlan = { ...subscription, target: { ...subscription.target, product: { platform: 'google' as const, type: 'subscription' as const, productId: 's', basePlanId: 'b' } } };
    expect(checkInAppOfferOpRules({ ...onBasePlan, idempotencyKey: computeInAppOfferIdempotencyKey(onBasePlan) }, 'google').join()).toMatch(/belongs to a Google Play one-time product/);

    const badId = op('createOffer', null, playOffer({ key: 'Winter_Sale' }));
    expect(checkInAppOfferOpRules(badId, 'google').join()).toMatch(/offer ID "Winter_Sale"/);

    const { regionsVersion: _v, ...noVersion } = op('createOffer', null, playOffer());
    expect(checkInAppOfferOpRules(noVersion, 'google').join()).toMatch(/needs regionsVersion/);

    const tampered = { ...op('createOffer', null, playOffer()), idempotencyKey: 'x' };
    expect(checkInAppOfferOpRules(tampered, 'google').join()).toMatch(/idempotencyKey doesn't match/);
  });

  it("refuses what the App Store API can't do: changing an offer code, deleting one, a price without a price point", () => {
    expect(checkOfferOpRules(op('updateOffer', appleCode(), appleCode({ prices: { US: { currency: 'USD', amount: '0.49', pricePointId: 'pp-us-049' } } })), 'apple').join()).toMatch(
      /can't change an offer code's prices/
    );
    expect(checkOfferOpRules(op('deleteOffer', appleCode({ active: false }), null), 'apple').join()).toMatch(/can't delete an offer code/);
    expect(checkOfferOpRules(op('createOffer', null, appleCode({ prices: { US: { currency: 'USD', amount: '0.99' } } })), 'apple').join()).toMatch(/must name an in-app purchase price point/);
    expect(checkOfferOpRules(op('createOffer', null, appleCode({ active: false })), 'apple').join()).toMatch(/created active/);
    expect(checkOfferOpRules(op('deactivateOffer', appleCode(), appleCode({ active: false })), 'apple')).toEqual([]);
  });

  it('refuses Play states the model must not write: an amount off of 0, unsorted tags, an end before the start; and a delete of a non-draft', () => {
    const zero = playOffer({ regions: { US: { availability: 'AVAILABLE', price: { type: 'absoluteDiscount', currency: 'USD', amount: '0' } } } });
    expect(checkInAppOfferOpRules(op('createOffer', null, zero), 'google').join()).toMatch(/US: absoluteDiscount must be above 0/);
    expect(checkInAppOfferOpRules(op('createOffer', null, playOffer({ tags: ['b', 'a'] })), 'google').join()).toMatch(/sorted/);
    const window = playOffer({ startTime: '2027-02-01T00:00:00Z', endTime: '2027-01-01T00:00:00Z' });
    expect(checkInAppOfferOpRules(op('createOffer', null, window), 'google').join()).toMatch(/endTime must be after startTime/);
    expect(checkInAppOfferOpRules(op('deleteOffer', playOffer(), null), 'google').join()).toMatch(/deletes only draft/);
    expect(() => parseChangeSet(plan({ packageName: 'com.example.app' }, [op('createOffer', null, { ...playOffer(), redemptionLimit: 51 })]))).toThrow(ChangeSetValidationError);
  });

  it('allows one op per offer and computes the update mask from the fields that differ', () => {
    const two = plan({ packageName: 'com.example.app' }, [op('createOffer', null, playOffer()), op('createOffer', null, playOffer(), { id: 'op-0002' })]);
    expect(() => parseChangeSet(two)).toThrow(/another op already changes play.oneTimeOffer "winter-sale"/);
    const before = playOffer();
    expect(changedPlayOneTimeOfferFields(before, playOffer({ endTime: '2027-01-31T00:00:00Z' }))).toEqual(['discountedOffer']);
    expect(changedPlayOneTimeOfferFields(before, playOffer({ tags: ['sale'] }))).toEqual(['offerTags']);
    const repriced = playOffer({ regions: { ...before.regions, US: { availability: 'AVAILABLE', price: { type: 'absoluteDiscount', currency: 'USD', amount: '2' } } } });
    expect(changedPlayOneTimeOfferFields(before, repriced)).toEqual(['regionalPricingAndAvailabilityConfigs']);
  });
});

describe('classifying offers on in-app purchases', () => {
  it('a create is ready when absent, done when already there, and resumes the activation of a matching draft', () => {
    const create = op('createOffer', null, playOffer());
    expect(classifyOfferOp(create, [], '2026-12-30').kind).toBe('ready');
    expect(classifyOfferOp(create, [storeOffer(playOffer())], '2026-12-30').kind).toBe('atTarget');
    const draft = classifyInAppOfferOp(create, [storeOffer(playOffer({ state: 'DRAFT' }))]);
    expect(draft).toMatchObject({ kind: 'ready', pending: ['activate'] });
    expect(classifyInAppOfferOp(create, [storeOffer(playOffer({ tags: ['other'] }))])).toMatchObject({ kind: 'drifted' });
  });

  it('never writes an offer read with problems, and finds offers by product', () => {
    const deactivate = op('deactivateOffer', playOffer(), playOffer({ state: 'INACTIVE' }));
    const unreadable = storeOffer(playOffer(), { problems: ['a preOrderOffer, which PricingKit does not support'] });
    expect(classifyInAppOfferOp(deactivate, [unreadable])).toMatchObject({ kind: 'drifted', message: expect.stringMatching(/can't be read unambiguously/) });
    const otherProduct = storeOffer(playOffer(), { inApp: { productId: 'coins_500', offer: playOffer() } });
    expect(classifyInAppOfferOp(deactivate, [otherProduct])).toMatchObject({ kind: 'drifted', message: expect.stringMatching(/no longer exists/) });
    expect(classifyInAppOfferOp(deactivate, [storeOffer(playOffer())]).kind).toBe('ready');
  });

  it('App Store offer codes: active flag decides activate / deactivate; another price is a change', () => {
    const deactivate = op('deactivateOffer', appleCode(), appleCode({ active: false }));
    expect(classifyInAppOfferOp(deactivate, [storeOffer(appleCode())]).kind).toBe('ready');
    expect(classifyInAppOfferOp(deactivate, [storeOffer(appleCode({ active: false }))]).kind).toBe('atTarget');
    const repriced = appleCode({ prices: { ...appleCode().prices, US: { currency: 'USD', amount: '0.49', pricePointId: 'pp-us-049' } } });
    expect(classifyInAppOfferOp(deactivate, [storeOffer(repriced)]).kind).toBe('drifted');
  });
});

describe('undoing offers on in-app purchases', () => {
  it('an App Store offer code create is undone by deactivating it (the API has no delete)', () => {
    const inverse = invertOfferOp(op('createOffer', null, appleCode()));
    expect(inverse.op).toMatchObject({ kind: 'deactivateOffer', after: { active: false } });
    expect(inverse.caveat).toMatch(/can't delete an offer code/);
  });

  it('a Play create is deactivated when it took effect, its draft deleted when only the create was sent, and nothing guessed otherwise', () => {
    const create = op('createOffer', null, playOffer());
    expect(invertInAppOfferOp(create).op).toMatchObject({ kind: 'deactivateOffer', after: { state: 'INACTIVE' } });
    expect(invertInAppOfferOp(create, { failed: true, response: { createSent: true } }).op).toMatchObject({ kind: 'deleteOffer', before: { state: 'DRAFT' } });
    expect(invertInAppOfferOp(create, { failed: true, response: {} }).notReversible).toMatch(/doesn't say how far/);
    expect(invertInAppOfferOp(create, { failed: true, response: { createSent: true, activationSent: true, activated: 'unknown' } }).notReversible).toMatch(/activation got no answer/);
    // Activated, then failed (e.g. a later step): the offer is ACTIVE, so undo deactivates it
    expect(invertInAppOfferOp(create, { failed: true, response: { createSent: true, created: true, activationSent: true, activated: true } }).op).toMatchObject({ kind: 'deactivateOffer', after: { state: 'INACTIVE' } });
  });

  it('a Play update is reversed, except regions moved to a new billing currency, which keep their new amount off', () => {
    const before = playOffer();
    const after = playOffer({
      regions: {
        US: { availability: 'AVAILABLE', price: { type: 'absoluteDiscount', currency: 'USD', amount: '2' } },
        DE: { availability: 'AVAILABLE', price: { type: 'absoluteDiscount', currency: 'EUR', amount: '0.9' } },
        AR: { availability: 'AVAILABLE', price: { type: 'absoluteDiscount', currency: 'USD', amount: '1' } },
      },
    });
    const withAr = { ...before, regions: { ...before.regions, AR: { availability: 'AVAILABLE' as const, price: { type: 'absoluteDiscount' as const, currency: 'ARS', amount: '900' } } } };
    const inverse = invertInAppOfferOp(op('updateOffer', withAr, after));
    expect(inverse.op?.kind).toBe('updateOffer');
    const target = inverse.op!.after as PlayOneTimeOfferState;
    expect(target.regions.US.price).toEqual(before.regions.US.price);
    expect(target.regions.AR.price).toEqual({ type: 'absoluteDiscount', currency: 'USD', amount: '1' });
    expect(inverse.caveat).toMatch(/AR keeps its new amount off/);
  });

  it('activating a draft is undone by deactivating (no way back to draft); a delete by re-creating the draft', () => {
    const activate = invertInAppOfferOp(op('activateOffer', playOffer({ state: 'DRAFT' }), playOffer()));
    expect(activate.op).toMatchObject({ kind: 'deactivateOffer', after: { state: 'INACTIVE' } });
    const del = invertInAppOfferOp(op('deleteOffer', playOffer({ state: 'DRAFT' }), null));
    expect(del.op).toMatchObject({ kind: 'createOffer', before: null, after: { state: 'DRAFT' }, regionsVersion: '2025/03' });
  });
});

describe('offer specs', () => {
  it('a subscription offer spec refuses the in-app offer kinds (they have no mode or duration)', () => {
    expect(() =>
      parseOfferSpec({
        id: 'winter-sale',
        productRef: playProduct,
        kind: 'play.oneTimeOffer',
        mode: 'PAY_UP_FRONT',
        duration: 'P1M',
        pricing: { type: 'fixed', prices: { US: '0.99' } },
        territories: ['US'],
        syncWithBase: false,
      })
    ).toThrow(/list it under inAppOffers/);
  });
});
