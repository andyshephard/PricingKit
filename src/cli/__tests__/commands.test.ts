// The CLI commands end to end, in-process, against the adapter fakes: the
// App Store client (appleApiRequest) and the Google Play client
// (googlePlayFetch) are mocked, so nothing leaves the process.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const appleApiRequest = vi.fn();
vi.mock('@/lib/apple-connect/client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/apple-connect/client')>();
  return { ...actual, appleApiRequest: (...args: unknown[]) => appleApiRequest(...args) };
});
const googlePlayFetch = vi.fn();
vi.mock('@/lib/google-play/client', () => ({ googlePlayFetch: (...args: unknown[]) => googlePlayFetch(...args) }));

import { FakeAppleServer, SUB_ID } from '@/lib/adapters/__tests__/fake-apple';
import { OFFER_SUB_ID, type FakeOfferServer } from '@/lib/adapters/__tests__/fake-apple-offers';
import { basePriceOps, parseChangeSet, parseStateSnapshot, PRICING_SPEC_KIND } from '@/lib/pricing';
import { fakeAppleEnv, FakePlay, offerServer, run, tempDir, throwawayRsaPem } from './fixtures';

const BUNDLE = 'com.example.app';
const PKG = 'com.example.app';

let apple: FakeAppleServer;
let offers: FakeOfferServer;
let play: FakePlay;
let googleEnv: Record<string, string>;
let appleEnv: Record<string, string>;
let tmp: ReturnType<typeof tempDir>;

beforeEach(async () => {
  apple = new FakeAppleServer();
  apple.seed('US', '24.99');
  apple.seed('GB', '24.99');
  apple.seed('DE', '27.99');
  offers = offerServer();
  play = new FakePlay();
  appleApiRequest.mockReset();
  appleApiRequest.mockImplementation((credentials: unknown, endpoint: string, options?: Record<string, unknown>) =>
    endpoint.includes(OFFER_SUB_ID) || endpoint.startsWith('/subscriptionPromotionalOffers') ? offers.handle(credentials, endpoint, options) : apple.handle(credentials, endpoint, options)
  );
  googlePlayFetch.mockReset();
  googlePlayFetch.mockImplementation(play.handle);
  googleEnv = {
    GOOGLE_SERVICE_ACCOUNT_JSON: JSON.stringify({
      type: 'service_account',
      client_email: 'robot@example-project.iam.gserviceaccount.com',
      private_key_id: 'abcdef0123456789',
      private_key: await throwawayRsaPem(),
    }),
  };
  appleEnv = await fakeAppleEnv();
  tmp = tempDir();
});

afterEach(() => {
  tmp.cleanup();
});

function writeSpec(spec: unknown, name = 'spec.json'): string {
  const path = join(tmp.dir, name);
  writeFileSync(path, JSON.stringify(spec));
  return path;
}

const appleSpec = (targets: unknown, extra: Record<string, unknown> = {}) => ({
  kind: PRICING_SPEC_KIND,
  schemaVersion: 1,
  app: { bundleId: BUNDLE },
  products: [{ product: { platform: 'apple', type: 'subscription', id: SUB_ID }, targets, ...extra }],
});

describe('export', () => {
  it('prints an App Store subscription as a state snapshot with --json', async () => {
    const r = await run(['export', '--bundle-id', BUNDLE, '--subscription', SUB_ID, '--json'], { env: appleEnv });
    expect(r.code).toBe(0);
    const snapshot = parseStateSnapshot(r.stdout);
    expect(snapshot.kind).toBe('pricingkit.state');
    expect(snapshot.app).toEqual({ bundleId: BUNDLE });
    expect(snapshot.capturedAt).toBe('2030-01-01T00:00:00.000Z');
    expect(snapshot.products[0].territories.GB.current).toMatchObject({ currency: 'GBP', amount: '24.99' });
    expect(apple.writes()).toEqual([]);
  });

  it('prints a table without --json and writes the snapshot with --out', async () => {
    const r = await run(['export', '--bundle-id', BUNDLE, '--subscription', SUB_ID, '--out', 'state.json'], { env: appleEnv, cwd: tmp.dir });
    expect(r.code).toBe(0);
    expect(r.stdout).toMatch(/DE\s+27\.99 EUR/);
    expect(() => JSON.parse(r.stdout)).toThrow();
    const written = parseStateSnapshot(readFileSync(join(tmp.dir, 'state.json'), 'utf8'));
    expect(Object.keys(written.products[0].territories).sort()).toEqual(['DE', 'GB', 'US']);
  });

  it('reads a Google Play base plan', async () => {
    const r = await run(['export', '--package-name', PKG, '--subscription', 'pro', '--base-plan', 'annual', '--json'], { env: googleEnv });
    expect(r.code).toBe(0);
    const snapshot = parseStateSnapshot(r.stdout);
    expect(snapshot.app).toEqual({ packageName: PKG });
    expect(snapshot.products[0].product).toEqual({ platform: 'google', type: 'subscription', productId: 'pro', basePlanId: 'annual' });
    expect(snapshot.products[0].territories.US.current).toEqual({ currency: 'USD', amount: '29.99' });
  });

  it('needs --base-plan on Google Play and a numeric subscription ID on the App Store', async () => {
    expect((await run(['export', '--package-name', PKG, '--subscription', 'pro'], { env: googleEnv })).code).toBe(1);
    const r = await run(['export', '--bundle-id', BUNDLE, '--subscription', 'com.example.app.pro'], { env: appleEnv });
    expect(r.code).toBe(1);
    expect(r.stderr).toMatch(/numeric App Store Connect subscription ID/);
    expect(appleApiRequest).not.toHaveBeenCalled();
  });

  it('charges every request to the run budget and stops when it is spent', async () => {
    const r = await run(['export', '--bundle-id', BUNDLE, '--subscription', SUB_ID, '--budget', '1'], { env: appleEnv });
    expect(r.code).toBe(0);
    expect(r.stderr).toContain('1 of 1 store requests used');

    const offersRun = await run(['offers', '--bundle-id', BUNDLE, '--subscription', OFFER_SUB_ID, '--budget', '2', '--json'], { env: appleEnv });
    expect(offersRun.code).toBe(1);
    expect(JSON.parse(offersRun.stdout).error).toMatchObject({ code: 'BUDGET_EXCEEDED', status: 429 });
  });

  it('keeps store client logging off stdout, so --json stays parseable', async () => {
    appleApiRequest.mockImplementationOnce(async (...args: unknown[]) => {
      console.log('[Apple API] 503 on GET ... Retry 1/3');
      return apple.handle(...(args as Parameters<FakeAppleServer['handle']>));
    });
    const r = await run(['export', '--bundle-id', BUNDLE, '--subscription', SUB_ID, '--json'], { env: appleEnv });
    expect(r.code).toBe(0);
    expect(() => JSON.parse(r.stdout)).not.toThrow();
    expect(r.stderr).toContain('Retry 1/3');
  });
});

describe('plan', () => {
  it('writes and prints a ChangeSet, exits 2 when there are ops, and sends only reads', async () => {
    const spec = writeSpec(appleSpec({ type: 'fixed', prices: { US: '29.99', GB: '26.50', DE: '27.99' } }));
    const r = await run(['plan', '--spec', spec, '--out', 'plan.json', '--json'], { env: appleEnv, cwd: tmp.dir });
    expect(r.code).toBe(2);
    const printed = parseChangeSet(r.stdout);
    const written = parseChangeSet(readFileSync(join(tmp.dir, 'plan.json'), 'utf8'));
    expect(written).toEqual(printed);
    expect(printed.app).toEqual({ bundleId: BUNDLE });
    expect(basePriceOps(printed).map((op) => [op.target.territory, op.kind, op.before?.amount, op.after?.amount])).toEqual([
      ['GB', 'setPrice', '24.99', '26.99'],
      ['US', 'setPrice', '24.99', '29.99'],
    ]);
    expect(basePriceOps(printed)[0].after?.pricePointId).toBe(apple.point('GB', '26.99'));
    expect(printed.skipped).toEqual([expect.objectContaining({ territory: 'DE', reason: 'ALREADY_AT_TARGET' })]);
    // Dry run: GETs only, and adapter writes never reached
    expect(apple.calls.length).toBeGreaterThan(0);
    expect(apple.writes()).toEqual([]);
  });

  it('never overwrites the default plan file unless told to', async () => {
    const spec = writeSpec(appleSpec({ type: 'fixed', prices: { US: '29.99' } }));
    writeFileSync(join(tmp.dir, 'pricingkit-plan.json'), 'keep me');
    const refused = await run(['plan', '--spec', spec], { env: appleEnv, cwd: tmp.dir });
    expect(refused.code).toBe(1);
    expect(refused.stderr).toMatch(/pricingkit-plan\.json already exists\. Pass --force/);
    expect(readFileSync(join(tmp.dir, 'pricingkit-plan.json'), 'utf8')).toBe('keep me');
    expect(appleApiRequest).not.toHaveBeenCalled();

    expect((await run(['plan', '--spec', spec, '--force'], { env: appleEnv, cwd: tmp.dir })).code).toBe(2);
    expect(parseChangeSet(readFileSync(join(tmp.dir, 'pricingkit-plan.json'), 'utf8')).ops).toHaveLength(1);

    // Naming the file is explicit enough
    writeFileSync(join(tmp.dir, 'mine.json'), 'old');
    expect((await run(['plan', '--spec', spec, '--out', 'mine.json'], { env: appleEnv, cwd: tmp.dir })).code).toBe(2);
    expect(parseChangeSet(readFileSync(join(tmp.dir, 'mine.json'), 'utf8')).ops).toHaveLength(1);
  });

  it('exits 0 with an empty plan when everything is at target', async () => {
    const spec = writeSpec(appleSpec({ type: 'fixed', prices: { US: '24.99', DE: '27.99' } }));
    const r = await run(['plan', '--spec', spec, '--out', 'plan.json'], { env: appleEnv, cwd: tmp.dir });
    expect(r.code).toBe(0);
    expect(r.stdout).toContain('No changes');
    expect(r.stdout).toContain('Dry run');
    expect(parseChangeSet(readFileSync(join(tmp.dir, 'plan.json'), 'utf8')).ops).toEqual([]);
  });

  it('plans percent-of-current targets snapped to each territory, scheduled when the spec says so', async () => {
    const spec = writeSpec(appleSpec({ type: 'percentOfCurrent', percent: '120', territories: ['US', 'GB'] }, { startDate: '2030-06-01', snap: 'floor' }));
    const r = await run(['plan', '--spec', spec, '--json', '--state-out', 'state.json'], { env: appleEnv, cwd: tmp.dir });
    expect(r.code).toBe(2);
    const plan = parseChangeSet(r.stdout);
    // 24.99 x 1.2 = 29.988. Floor: GB's ladder gives 26.99; US's next point is 29.99 (above), so 24.99,
    // which is still an op: it schedules a future price
    expect(basePriceOps(plan).map((op) => [op.target.territory, op.kind, op.after?.amount, op.after?.startDate])).toEqual([
      ['GB', 'schedulePrice', '26.99', '2030-06-01'],
      ['US', 'schedulePrice', '24.99', '2030-06-01'],
    ]);
    // The file holds exactly what was printed
    expect(readFileSync(join(tmp.dir, 'pricingkit-plan.json'), 'utf8')).toBe(r.stdout);
    expect(parseStateSnapshot(readFileSync(join(tmp.dir, 'state.json'), 'utf8')).products).toHaveLength(1);
    expect(apple.writes()).toEqual([]);
  });

  it('plans a floor snap below the ladder at the nearest point and warns on the op', async () => {
    const spec = writeSpec(appleSpec({ type: 'fixed', prices: { US: '10' } }, { snap: 'floor' }));
    const r = await run(['plan', '--spec', spec, '--json'], { env: appleEnv, cwd: tmp.dir });
    expect(r.code).toBe(2);
    const plan = parseChangeSet(r.stdout);
    const ops = basePriceOps(plan);
    expect(ops.map((op) => [op.target.territory, op.after?.amount])).toEqual([['US', '19.99']]);
    expect(plan.skipped ?? []).toEqual([]);
    expect(plan.warnings).toContainEqual({ opId: ops[0].id, message: expect.stringMatching(/^US: No price point at or below the target 10 USD; used the nearest one, 19\.99/) });
  });

  it('plans Google Play base plan prices with only reads (price conversion is a read-only call)', async () => {
    const spec = writeSpec({
      kind: PRICING_SPEC_KIND,
      schemaVersion: 1,
      app: { packageName: PKG },
      products: [{ product: { platform: 'google', type: 'subscription', productId: 'pro', basePlanId: 'annual' }, targets: { type: 'fixed', prices: { GB: '27.99', US: '29.99' } } }],
    });
    const r = await run(['plan', '--spec', spec, '--json'], { env: googleEnv, cwd: tmp.dir });
    expect(r.code).toBe(2);
    const plan = parseChangeSet(r.stdout);
    expect(basePriceOps(plan).map((op) => [op.target.territory, op.before?.amount, op.after?.amount])).toEqual([['GB', '24.99', '27.99']]);
    // The regions version the PATCH will send is Play's current one, recorded in the plan for review
    expect(basePriceOps(plan)[0].options).toEqual({ regionsVersion: '2025/10' });
    expect(play.calls.length).toBeGreaterThan(0);
    expect(play.writes()).toEqual([]);
  });

  describe('a Play region whose billing currency changed (AR ARS -> USD)', () => {
    const pro = { platform: 'google', type: 'subscription', productId: 'pro', basePlanId: 'annual' };
    beforeEach(() => {
      play.subscription.basePlans[0].regionalConfigs.push({ regionCode: 'AR', price: { currencyCode: 'ARS', units: '9999' }, newSubscriberAvailability: true } as never);
    });

    it('plans a USD price for AR when the spec gives one, and diff shows the currency change and a warning', async () => {
      const spec = writeSpec({ kind: PRICING_SPEC_KIND, schemaVersion: 1, app: { packageName: PKG }, products: [{ product: pro, targets: { type: 'fixed', prices: { AR: { amount: '4.99', currency: 'USD' } } } }] });
      const r = await run(['plan', '--spec', spec, '--out', 'plan.json'], { env: googleEnv, cwd: tmp.dir });
      expect(r.code).toBe(2);
      const plan = parseChangeSet(readFileSync(join(tmp.dir, 'plan.json'), 'utf8'));
      const [op] = basePriceOps(plan);
      expect(op).toMatchObject({ kind: 'setPrice', target: { territory: 'AR' }, before: { currency: 'ARS', amount: '9999' }, after: { currency: 'USD', amount: '4.99' } });
      expect(play.writes()).toEqual([]);
      const diff = await run(['diff', join(tmp.dir, 'plan.json')], { cwd: tmp.dir });
      expect(diff.stdout).toMatch(/AR\s+setPrice\s+9999 ARS\s+4\.99 USD\s+currency ARS -> USD/);
      expect(diff.stdout).toMatch(/AR: billing now in USD \(was ARS 9999\)/);
    });

    it('converts a bare AR amount from ARS into USD, with a warning on the op naming both currencies and the rate', async () => {
      const spec = writeSpec({ kind: PRICING_SPEC_KIND, schemaVersion: 1, app: { packageName: PKG }, products: [{ product: pro, targets: { type: 'fixed', prices: { GB: '27.99', AR: '14561.1' }, exchangeRates: { ARS: '1456.11' } } }] });
      const r = await run(['plan', '--spec', spec, '--json'], { env: googleEnv, cwd: tmp.dir });
      const plan = parseChangeSet(r.stdout);
      expect(basePriceOps(plan).map((o) => o.target.territory)).toEqual(['AR', 'GB']);
      const ar = basePriceOps(plan).find((o) => o.target.territory === 'AR')!;
      expect(ar).toMatchObject({ before: { currency: 'ARS', amount: '9999' }, after: { currency: 'USD' } });
      expect(plan.skipped ?? []).not.toContainEqual(expect.objectContaining({ territory: 'AR' }));
      expect(plan.warnings).toContainEqual({ opId: ar.id, message: expect.stringMatching(/AR: billing now in USD \(was ARS 9999\); the fixed price 14561\.1 was read as ARS and converted ARS 14561\.1 to USD 10(\.00)? at 1 USD = 1456\.11 ARS \(the spec's exchangeRates\)/) });
      expect(plan.dataFreshness).toContainEqual(expect.objectContaining({ id: 'exchangeRates' }));
    });

    it('warns, naming AR, when a plan leaves it in the old currency', async () => {
      const spec = writeSpec({ kind: PRICING_SPEC_KIND, schemaVersion: 1, app: { packageName: PKG }, products: [{ product: pro, targets: { type: 'fixed', prices: { GB: '27.99' } } }] });
      const r = await run(['plan', '--spec', spec, '--json'], { env: googleEnv, cwd: tmp.dir });
      const plan = parseChangeSet(r.stdout);
      expect(basePriceOps(plan).map((o) => o.target.territory)).toEqual(['GB']);
      expect(plan.warnings).toContainEqual({ opId: '-', message: expect.stringMatching(/AR: billing now in USD \(was ARS 9999\)\. No price in USD is planned for it/) });
    });
  });

  it('refuses an invalid spec, naming the problem', async () => {
    const spec = writeSpec(appleSpec({ type: 'fixed', prices: { GBR: 4.99 } }));
    const r = await run(['plan', '--spec', spec, '--json'], { env: appleEnv, cwd: tmp.dir });
    expect(r.code).toBe(1);
    const error = JSON.parse(r.stdout).error;
    expect(error.code).toBe('INVALID_SPEC');
    expect(error.message).toMatch(/products\.0\.targets\.prices\.GBR/);
    expect(appleApiRequest).not.toHaveBeenCalled();
  });

  it('refuses a command-line app that differs from the spec', async () => {
    const spec = writeSpec(appleSpec({ type: 'fixed', prices: { US: '29.99' } }));
    const r = await run(['plan', '--spec', spec, '--bundle-id', 'com.example.other'], { env: appleEnv, cwd: tmp.dir });
    expect(r.code).toBe(1);
    expect(r.stderr).toMatch(/not the app in the spec/);
  });
});

describe('diff', () => {
  async function makePlan(prices: Record<string, string>): Promise<string> {
    const spec = writeSpec(appleSpec({ type: 'fixed', prices }));
    await run(['plan', '--spec', spec, '--out', 'plan.json'], { env: appleEnv, cwd: tmp.dir });
    return join(tmp.dir, 'plan.json');
  }

  it('summarises a plan for people, with no store requests and no credentials', async () => {
    const plan = await makePlan({ US: '29.99', GB: '26.50', DE: '27.99' });
    appleApiRequest.mockClear();
    const r = await run(['diff', plan], { cwd: tmp.dir });
    expect(r.code).toBe(2);
    // No store requests, so no request count line
    expect(r.stderr).toBe('');
    expect(r.stdout).toContain('2 changes (setPrice 2)');
    expect(r.stdout).toMatch(/US\s+setPrice\s+24\.99 USD\s+29\.99 USD\s+\+20\.01%/);
    expect(r.stdout).toContain('Skipped 1 territories (ALREADY_AT_TARGET 1)');
    expect(appleApiRequest).not.toHaveBeenCalled();
  });

  it('prints a planSummary with --json and exits 0 for an empty plan', async () => {
    const plan = await makePlan({ US: '24.99' });
    const r = await run(['diff', '--plan', plan, '--json']);
    expect(r.code).toBe(0);
    const summary = JSON.parse(r.stdout);
    expect(summary).toMatchObject({ kind: 'pricingkit.planSummary', schemaVersion: 1, opCount: 0, byKind: {}, products: [] });
    expect(summary.changeSetHash).toMatch(/^[0-9a-f]{32}$/);
  });

  it('groups ops per product in the JSON summary', async () => {
    const plan = await makePlan({ US: '29.99', GB: '26.50' });
    const summary = JSON.parse((await run(['diff', plan, '--json'])).stdout);
    expect(summary.opCount).toBe(2);
    expect(summary.products).toHaveLength(1);
    expect(summary.products[0].key).toBe(`apple:subscription:${SUB_ID}`);
    expect(summary.products[0].ops[0]).toMatchObject({ id: 'op-0001', kind: 'setPrice', territory: 'GB', change: '+8.00%' });
  });

  it('refuses a tampered plan', async () => {
    const plan = await makePlan({ US: '29.99' });
    const parsed = JSON.parse(readFileSync(plan, 'utf8'));
    parsed.ops[0].after.amount = '1.00';
    writeFileSync(plan, JSON.stringify(parsed));
    const r = await run(['diff', plan, '--json']);
    expect(r.code).toBe(1);
    expect(JSON.parse(r.stdout).error).toMatchObject({ code: 'INVALID_PLAN' });
  });

  it('needs a plan file that exists', async () => {
    expect((await run(['diff'])).code).toBe(1);
    const r = await run(['diff', 'missing.json'], { cwd: tmp.dir });
    expect(r.code).toBe(1);
    expect(r.stderr).toMatch(/Can't read plan file missing\.json \(ENOENT\)/);
  });
});

describe('offers', () => {
  it('lists the offers with prices per territory', async () => {
    const r = await run(['offers', '--bundle-id', BUNDLE, '--subscription', OFFER_SUB_ID], { env: appleEnv });
    expect(r.code).toBe(0);
    expect(r.stdout).toContain('apple.promo  example_half "Half price year"  PAY_UP_FRONT P1Y x1  (id promo-1)');
    expect(r.stdout).toMatch(/GB\s+13\.99 GBP/);
    expect(offers.calls.every((c) => c.method === 'GET')).toBe(true);
  });

  it('prints a pricingkit.offers document with --json and filters by --kind', async () => {
    const r = await run(['offers', '--bundle-id', BUNDLE, '--subscription', OFFER_SUB_ID, '--json', '--kind', 'apple.promo'], { env: appleEnv });
    expect(r.code).toBe(0);
    const list = JSON.parse(r.stdout);
    expect(list).toMatchObject({ kind: 'pricingkit.offers', schemaVersion: 1, app: { bundleId: BUNDLE }, product: { platform: 'apple', type: 'subscription', id: OFFER_SUB_ID } });
    expect(list.offers.map((o: { key: string }) => o.key)).toEqual(['example_half']);
    expect(list.offers[0].prices.US).toMatchObject({ currency: 'USD', amount: '29.99' });

    const none = JSON.parse((await run(['offers', '--bundle-id', BUNDLE, '--subscription', OFFER_SUB_ID, '--json', '--kind', 'apple.winBack'], { env: appleEnv })).stdout);
    expect(none.offers).toEqual([]);
  });

  it('checks --kind and keeps --base-plan for Google Play', async () => {
    expect((await run(['offers', '--bundle-id', BUNDLE, '--subscription', OFFER_SUB_ID, '--base-plan', 'annual'], { env: appleEnv })).stderr).toMatch(/--base-plan is for Google Play only/);
    expect((await run(['offers', '--bundle-id', BUNDLE, '--subscription', OFFER_SUB_ID, '--kind', 'promo'], { env: appleEnv })).code).toBe(1);
  });
});
