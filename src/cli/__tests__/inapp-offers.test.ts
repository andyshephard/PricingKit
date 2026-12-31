// The CLI with offers on in-app purchases (PRI-253), end to end against the
// stateful fakes: Google Play one-time product offers and App Store in-app
// purchase offer codes. offers --in-app, plan with inAppOffers, diff, apply,
// undo and offer activate|deactivate|delete --in-app. Store clients are
// mocked: nothing leaves the process.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const googlePlayFetch = vi.fn();
vi.mock('@/lib/google-play/client', () => ({ googlePlayFetch: (...args: unknown[]) => googlePlayFetch(...args) }));
const appleApiRequest = vi.fn();
vi.mock('@/lib/apple-connect/client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/apple-connect/client')>();
  return {
    ...actual,
    appleApiRequest: (...args: unknown[]) => appleApiRequest(...args),
    getAppIdForBundleId: async (credentials: { bundleId: string }) => (credentials.bundleId === 'com.example.app' ? 'app-1' : null),
  };
});

import { discountedOfferResource, FakePlayOneTimeOffers, OT_PKG, OT_PRODUCT } from '@/lib/adapters/__tests__/fake-play-one-time-offers';
import { FakeIapOfferCodes, IAP_ID, IAP_SKU } from '@/lib/adapters/__tests__/fake-apple-iap-offer-codes';
import { changeSetHash, parseChangeSet } from '@/lib/pricing';
import { fakeAppleEnv, run, tempDir, throwawayRsaPem } from './fixtures';
import { TOOLS } from '../mcp';
import { applySummary } from '../commands/apply';

let tmp: ReturnType<typeof tempDir>;
const writeJson = (name: string, value: unknown) => writeFileSync(join(tmp.dir, name), JSON.stringify(value));
const readPlan = (name: string) => parseChangeSet(readFileSync(join(tmp.dir, name), 'utf8'));

beforeEach(() => {
  tmp = tempDir();
});
afterEach(() => tmp.cleanup());

describe('Google Play one-time product offers', () => {
  let store: FakePlayOneTimeOffers;
  let env: Record<string, string>;
  beforeEach(async () => {
    store = new FakePlayOneTimeOffers();
    googlePlayFetch.mockReset();
    googlePlayFetch.mockImplementation(store.handle as never);
    env = {
      GOOGLE_SERVICE_ACCOUNT_JSON: JSON.stringify({ type: 'service_account', client_email: 'robot@example-project.iam.gserviceaccount.com', private_key_id: 'abcdef0123456789', private_key: await throwawayRsaPem() }),
    };
  });

  it('offers --in-app lists the offers of the first purchase option', async () => {
    store.seed(discountedOfferResource());
    const r = await run(['offers', '--package-name', OT_PKG, '--in-app', OT_PRODUCT], { env, cwd: tmp.dir });
    expect(r.code).toBe(0);
    expect(r.stdout).toMatch(/play\.oneTimeOffer {2}winter-sale {2}ACTIVE {2}\(purchase option buy\)/);
    expect(r.stdout).toMatch(/US +1 USD off/);
    const json = await run(['offers', '--package-name', OT_PKG, '--in-app', OT_PRODUCT, '--json'], { env, cwd: tmp.dir });
    expect(JSON.parse(json.stdout).product).toEqual({ platform: 'google', type: 'inapp', productId: OT_PRODUCT, purchaseOptionId: 'buy' });
  });

  it('plan with inAppOffers -> diff -> apply -> undo', async () => {
    writeJson('offers.json', {
      kind: 'pricingkit.offerPlanSpec',
      schemaVersion: 1,
      app: { packageName: OT_PKG },
      inAppOffers: [
        { id: 'spring', kind: 'play.oneTimeOffer', product: OT_PRODUCT, pricing: { type: 'percentOfCurrent', percent: '75', basis: 'perPeriod', snap: 'floor' }, play: { endTime: '2031-03-31T00:00:00Z' } },
      ],
    });
    const planned = await run(['plan', '--spec', 'offers.json', '--out', 'plan.json'], { env, cwd: tmp.dir });
    expect(planned.code).toBe(2);
    expect(planned.stdout).toMatch(/One-time product offer spring on coins_100: create \(op-0001\)/i);
    expect(planned.stdout).toMatch(/US +4\.99 USD +3\.74 USD +3\.74 USD +1\.25 USD/);
    expect(store.writes()).toEqual([]);
    const plan = readPlan('plan.json');
    expect(plan.schemaVersion).toBe(5);

    const diff = await run(['diff', 'plan.json'], { env: {}, cwd: tmp.dir });
    expect(diff.code).toBe(2);
    expect(diff.stdout).toMatch(/op-0001 +US +createOffer play\.oneTimeOffer spring +- +- +- -> 1\.25 USD off/);
    expect(diff.stdout).toMatch(/Play one-time product offer times:\n {2}spring on [^\n]*: endTime: none -> 2031-03-31T00:00:00Z/);
    const diffJson = JSON.parse((await run(['diff', 'plan.json', '--json'], { env: {}, cwd: tmp.dir })).stdout);
    expect(diffJson.inAppOfferTimeChanges).toEqual([expect.objectContaining({ opId: 'op-0001', offerId: 'spring', timeChanges: ['endTime: none -> 2031-03-31T00:00:00Z'] })]);
    expect(applySummary(plan)).toContain('  Play one-time product offer spring: endTime: none -> 2031-03-31T00:00:00Z');

    const applied = await run(['apply', 'plan.json', '--confirm', changeSetHash(plan)], { env, cwd: tmp.dir });
    expect(applied.code).toBe(0);
    expect(store.offers.get('spring')?.state).toBe('ACTIVE');

    const undo = await run(['undo', 'plan.json', 'plan.run.json', '--out', 'undo.json'], { env: {}, cwd: tmp.dir });
    expect(undo.code).toBe(2);
    expect(readPlan('undo.json').ops[0]).toMatchObject({ kind: 'deactivateOffer' });
  });

  it('plan with a strategy-priced in-app offer (PRI-257): multipliersFile inlined, PPP fills listed, reference data recorded', async () => {
    writeFileSync(join(tmp.dir, 'm.csv'), 'territory,multiplier\nUS,1\nGB,0.6\n');
    writeJson('offers.json', {
      kind: 'pricingkit.offerPlanSpec',
      schemaVersion: 1,
      app: { packageName: OT_PKG },
      inAppOffers: [{ id: 'by-index', kind: 'play.oneTimeOffer', product: OT_PRODUCT, pricing: { type: 'strategy', strategy: 'custom', base: { territory: 'US', amount: '2.99' }, multipliersFile: 'm.csv' } }],
    });
    const planned = await run(['plan', '--spec', 'offers.json', '--out', 'plan.json'], { env, cwd: tmp.dir });
    expect(planned.code).toBe(2);
    const plan = readPlan('plan.json');
    expect(plan.ops[0]).toMatchObject({ kind: 'createOffer' });
    // DE isn't in the table: priced with its PPP multiplier, so PPP joins the reference data
    expect((plan.dataFreshness ?? []).map((f) => f.id)).toEqual(expect.arrayContaining(['ppp']));
    const messages = (plan.warnings ?? []).map((w) => w.message).join('\n');
    expect(messages).toMatch(/Priced by the custom strategy from US 2\.99/);
    expect(messages).toMatch(/PPP fill .*DE/);
  });

  it('offer deactivate|delete --in-app plans one lifecycle op; delete of an active offer is refused', async () => {
    store.seed(discountedOfferResource());
    const off = await run(['offer', 'deactivate', '--package-name', OT_PKG, '--in-app', OT_PRODUCT, '--offer', 'winter-sale', '--out', 'off.json'], { env, cwd: tmp.dir });
    expect(off.code).toBe(2);
    expect(readPlan('off.json').ops[0]).toMatchObject({ kind: 'deactivateOffer', after: { state: 'INACTIVE' } });
    const del = await run(['offer', 'delete', '--package-name', OT_PKG, '--in-app', OT_PRODUCT, '--offer', 'winter-sale', '--out', 'del.json'], { env, cwd: tmp.dir });
    expect(del.code).toBe(1);
    expect(del.stderr).toMatch(/deletes drafts only/);
    const wrong = await run(['offer', 'activate', '--package-name', OT_PKG, '--in-app', OT_PRODUCT, '--offer', 'x', '--base-plan', 'annual'], { env, cwd: tmp.dir });
    expect(wrong.stderr).toMatch(/--base-plan doesn't go with --in-app/);
  });
});

describe('App Store in-app purchase offer codes', () => {
  let store: FakeIapOfferCodes;
  let env: Record<string, string>;
  beforeEach(async () => {
    store = new FakeIapOfferCodes().addInAppPurchase(IAP_ID, IAP_SKU, { USA: ['0.49', '0.99', '1.99'], GBR: ['0.49', '0.89', '1.79'] }, { USA: '1.99', GBR: '1.79' });
    appleApiRequest.mockReset();
    appleApiRequest.mockImplementation(store.handle);
    env = await fakeAppleEnv();
  });

  it('offers --in-app finds the in-app purchase by product ID and lists its codes', async () => {
    store.seed(IAP_ID, 'HALFCOINS', { USA: '0.99' });
    const r = await run(['offers', '--bundle-id', 'com.example.app', '--in-app', IAP_SKU], { env, cwd: tmp.dir });
    expect(r.code).toBe(0);
    expect(r.stdout).toMatch(/apple\.iapOfferCode {2}HALFCOINS {2}active/);
    expect(r.stdout).toMatch(/US +0\.99 USD|US +USD 0\.99/);
    const missing = await run(['offers', '--bundle-id', 'com.example.app', '--in-app', 'com.other.coins'], { env, cwd: tmp.dir });
    expect(missing.code).toBe(1);
    expect(missing.stderr).toMatch(/not found in com\.example\.app/);
  });

  it('plan with inAppOffers -> apply; offer delete --in-app is refused (no API to delete); deactivate plans', async () => {
    writeJson('offers.json', {
      kind: 'pricingkit.offerPlanSpec',
      schemaVersion: 1,
      app: { bundleId: 'com.example.app' },
      inAppOffers: [
        { id: 'HALFCOINS', kind: 'apple.iapOfferCode', product: IAP_SKU, pricing: { type: 'percentOfCurrent', percent: '50', basis: 'perPeriod', snap: 'floor' }, apple: { eligibilities: ['NON_SPENDER'] } },
      ],
    });
    const planned = await run(['plan', '--spec', 'offers.json', '--out', 'plan.json'], { env, cwd: tmp.dir });
    expect(planned.code).toBe(2);
    expect(planned.stdout).toMatch(/HALFCOINS on com\.example\.app\.coins100: create/);
    const plan = readPlan('plan.json');
    const applied = await run(['apply', 'plan.json', '--confirm', changeSetHash(plan)], { env, cwd: tmp.dir });
    expect(applied.code).toBe(0);
    expect(store.codes).toHaveLength(1);

    const del = await run(['offer', 'delete', '--bundle-id', 'com.example.app', '--in-app', IAP_SKU, '--offer', 'HALFCOINS', '--out', 'del.json'], { env, cwd: tmp.dir });
    expect(del.code).toBe(1);
    expect(del.stderr).toMatch(/can't delete an in-app purchase offer code/);
    const off = await run(['offer', 'deactivate', '--bundle-id', 'com.example.app', '--in-app', IAP_SKU, '--offer', 'HALFCOINS', '--out', 'off.json'], { env, cwd: tmp.dir });
    expect(off.code).toBe(2);
    expect(readPlan('off.json').ops[0]).toMatchObject({ kind: 'deactivateOffer', after: { active: false } });
  });
});

describe('MCP', () => {
  it('the offers tool takes inApp instead of subscription', () => {
    const tool = TOOLS.find((t) => t.name === 'offers')!;
    expect(tool.argv!({ packageName: OT_PKG, inApp: OT_PRODUCT })).toEqual(['offers', '--package-name', OT_PKG, '--in-app', OT_PRODUCT]);
  });
});
