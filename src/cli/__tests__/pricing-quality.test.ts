// Phase 8 in the CLI: existing-subscriber classes, proceeds and tax in plans
// and diff, the no-consent guard, proceeds targets, custom multipliers from
// CSV, and reference data freshness. Store clients are mocked.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const appleApiRequest = vi.fn();
vi.mock('@/lib/apple-connect/client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/apple-connect/client')>();
  return { ...actual, appleApiRequest: (...args: unknown[]) => appleApiRequest(...args) };
});
const googlePlayFetch = vi.fn();
vi.mock('@/lib/google-play/client', () => ({ googlePlayFetch: (...args: unknown[]) => googlePlayFetch(...args) }));

import { FakeAppleServer, SUB_ID } from '@/lib/adapters/__tests__/fake-apple';
import { canonicalJson, fnv1a64, parseChangeSet, PRICING_SPEC_KIND, type BasePriceOp, type ChangeSet } from '@/lib/pricing';
import { formatPlanSummary, summarizeChangeSet } from '../commands/diff';
import { fakeAppleEnv, FakePlay, run, tempDir, throwawayRsaPem } from './fixtures';

const BUNDLE = 'com.example.app';
let apple: FakeAppleServer;
let play: FakePlay;
let appleEnv: Record<string, string>;
let googleEnv: Record<string, string>;
let tmp: ReturnType<typeof tempDir>;

beforeEach(async () => {
  apple = new FakeAppleServer();
  apple.seed('US', '24.99');
  apple.seed('GB', '24.99');
  apple.seed('DE', '27.99');
  play = new FakePlay();
  appleApiRequest.mockReset();
  appleApiRequest.mockImplementation(apple.handle);
  googlePlayFetch.mockReset();
  googlePlayFetch.mockImplementation(play.handle);
  appleEnv = await fakeAppleEnv();
  googleEnv = {
    GOOGLE_SERVICE_ACCOUNT_JSON: JSON.stringify({ type: 'service_account', client_email: 'robot@example-project.iam.gserviceaccount.com', private_key_id: 'abcdef0123456789', private_key: await throwawayRsaPem() }),
  };
  tmp = tempDir();
});
afterEach(() => tmp.cleanup());

const product = { platform: 'apple', type: 'subscription', id: SUB_ID };
const writeSpec = (products: unknown[], extra: object = {}, app: object = { bundleId: BUNDLE }) => {
  writeFileSync(join(tmp.dir, 'spec.json'), JSON.stringify({ kind: PRICING_SPEC_KIND, schemaVersion: 1, app, products, ...extra }));
  return 'spec.json';
};
const plan = (env = appleEnv, extra: string[] = []) => run(['plan', '--spec', 'spec.json', '--out', 'plan.json', ...extra], { env, cwd: tmp.dir });
const readPlan = () => parseChangeSet(readFileSync(join(tmp.dir, 'plan.json'), 'utf8'));

describe('existing subscribers in plans and diff', () => {
  // US +40% (+10 USD, within: not over 50%), GB a decrease, DE always needs consent
  const prices = { type: 'fixed', prices: { US: '34.99', GB: '19.99', DE: '29.99' } };

  it('classifies every territory, with proceeds, and diff shows the columns', async () => {
    writeSpec([{ product, targets: prices, preserveCurrentPrice: false, consent: { billingPeriod: 'P1Y' } }]);
    const r = await plan();
    expect(r.code).toBe(2);
    const changeSet = readPlan();
    const byTerritory = Object.fromEntries((changeSet.priceChanges ?? []).map((n) => [n.territory, n]));
    expect(byTerritory.US).toMatchObject({ classification: 'increase-within-no-consent-threshold', percent: '40.02', proceeds: { before: '17.49', after: '24.49' } });
    expect(byTerritory.GB).toMatchObject({ classification: 'decrease' });
    expect(byTerritory.DE).toMatchObject({ classification: 'increase-needs-consent', reasons: [expect.stringMatching(/DE requires consent for any price increase/)] });

    const diff = await run(['diff', 'plan.json'], { cwd: tmp.dir });
    expect(diff.stdout).toMatch(/Proceeds\*\s+Existing subscribers/);
    expect(diff.stdout).toContain('* planner notes, not covered by the plan hash.');
    expect(diff.stdout).toContain('Planner notes (not covered by the plan hash):');
    // preserveCurrentPrice: false is in the ops (covered by the hash): diff always says so
    expect(diff.stdout).toMatch(/WARNING: 3 App Store changes move EXISTING SUBSCRIBERS to the new price \(preserveCurrentPrice: false\)/);
    expect(diff.stdout).not.toMatch(/the plan's note says/);
    expect(diff.stdout).toMatch(/US\s+setPrice\s+24\.99 USD\s+34\.99 USD\s+\+40\.02%\s+17\.49 -> 24\.49\s+MOVES EXISTING SUBSCRIBERS: notified, no consent/);
    expect(diff.stdout).toMatch(/DE\s+setPrice.*NEEDS CONSENT/);
    expect(diff.stdout).toContain('Existing subscribers: ');
    expect(diff.stdout).toContain("Needs consent (subscribers who don't agree are lost at renewal): DE");
    expect(diff.stdout).toMatch(/Assumed \(not checked\):\n\s+- no price increase in the last 12 months/);
    const json = JSON.parse((await run(['diff', 'plan.json', '--json'], { cwd: tmp.dir })).stdout);
    expect(json.byExistingSubscribers).toEqual({ 'increase-within-no-consent-threshold': 1, decrease: 1, 'increase-needs-consent': 1 });
    expect(json.products[0].ops.find((o: { territory: string }) => o.territory === 'DE')).toMatchObject({ existingSubscribers: 'increase-needs-consent', proceeds: '20.99' });
  });

  it('diff recomputes the class from the op and warns when an edited plan left its note behind', async () => {
    writeSpec([{ product, targets: prices, preserveCurrentPrice: false }]);
    expect((await plan()).code).toBe(2);
    const changeSet = readPlan();
    const de = changeSet.ops.find((o) => (o as BasePriceOp).target.territory === 'DE') as BasePriceOp;
    expect(changeSet.priceChanges?.find((n) => n.opId === de.id)?.classification).toBe('increase-needs-consent');
    // Someone flips preserveCurrentPrice in the op (a new hash) but leaves the note as it was
    de.options = { preserveCurrentPrice: true };
    writeFileSync(join(tmp.dir, 'edited.json'), JSON.stringify(changeSet));
    const text = (await run(['diff', 'edited.json'], { cwd: tmp.dir })).stdout;
    expect(text).toMatch(/DE\s+setPrice.*new subscribers only\n/);
    expect(text).toContain(`WARNING: ${de.id} DE: the plan's note says increase-needs-consent, but the op gives increase-to-new-subscribers-only. The note was edited or is stale; the op is what applies.`);
    expect(text).not.toContain('Needs consent (subscribers');
    const json = JSON.parse((await run(['diff', 'edited.json', '--json'], { cwd: tmp.dir })).stdout);
    expect(json.noteMismatches).toEqual([{ opId: de.id, territory: 'DE', stored: 'increase-needs-consent', recomputed: 'increase-to-new-subscribers-only' }]);
    expect(json.byExistingSubscribers['increase-needs-consent']).toBeUndefined();
    // The same works the other way: a note edited to look harmless is overruled by the op
    const original = readPlan();
    for (const n of original.priceChanges ?? []) n.classification = 'decrease';
    writeFileSync(join(tmp.dir, 'whitewashed.json'), JSON.stringify(original));
    const whitewashed = (await run(['diff', 'whitewashed.json'], { cwd: tmp.dir })).stdout;
    expect(whitewashed).toMatch(/DE\s+setPrice.*NEEDS CONSENT/);
    expect(whitewashed).toMatch(/WARNING: op-\d+ DE: the plan's note says decrease, but the op gives increase-needs-consent/);
  });

  it('diff marks classes that rest on the note inputs and prints those inputs (not covered by the hash)', async () => {
    // US +40%, within the threshold on its own; a recent increase makes it need consent
    writeSpec([{ product, targets: prices, preserveCurrentPrice: false, consent: { billingPeriod: 'P1Y', lastIncreaseAt: '2029-06-01' } }]);
    expect((await plan()).code).toBe(2);
    const changeSet = readPlan();
    const usNote = changeSet.priceChanges!.find((n) => n.territory === 'US')!;
    expect(usNote.classification).toBe('increase-needs-consent');
    const honest = (await run(['diff', 'plan.json'], { cwd: tmp.dir })).stdout;
    expect(honest).toMatch(/US\s+setPrice.*MOVES EXISTING SUBSCRIBERS: NEEDS CONSENT \(inputs from note\)/);
    // DE needs consent whatever the inputs: no marker
    expect(honest).toMatch(/DE\s+setPrice.*NEEDS CONSENT\n/);
    expect(honest).toMatch(/dates, billing period and rates in its note \(not covered\)/);
    expect(honest).toMatch(/Class inputs \(from the notes, used as given\):\n\s+3 ops: effective \d{4}-\d{2}-\d{2}, billing P1Y, last increase 2029-06-01/);
    const json = JSON.parse((await run(['diff', 'plan.json', '--json'], { cwd: tmp.dir })).stdout);
    const usRow = json.products[0].ops.find((o: { territory: string }) => o.territory === 'US');
    expect(usRow).toMatchObject({ existingSubscribers: 'increase-needs-consent', existingSubscribersFromNoteInputs: true, existingSubscribersInputs: { billingPeriod: 'P1Y', lastIncreaseAt: '2029-06-01' } });
    expect(json.products[0].ops.find((o: { territory: string }) => o.territory === 'DE').existingSubscribersFromNoteInputs).toBeUndefined();

    // Editing the class and the inputs together gives no mismatch (nothing in the op disagrees),
    // but the inputs diff used are printed, so the missing last increase is visible
    usNote.classification = 'increase-within-no-consent-threshold';
    delete usNote.inputs!.lastIncreaseAt;
    writeFileSync(join(tmp.dir, 'edited.json'), JSON.stringify(changeSet));
    const edited = (await run(['diff', 'edited.json'], { cwd: tmp.dir })).stdout;
    expect(edited).not.toMatch(/the plan's note says/);
    expect(edited).toMatch(/1 op: effective \d{4}-\d{2}-\d{2}, billing P1Y, last increase none given/);
    expect(edited).toMatch(/2 ops: effective \d{4}-\d{2}-\d{2}, billing P1Y, last increase 2029-06-01/);
  });

  it('diff summarizes a Play one-time product setPrice that carries a planner note (no op-only class to compare)', () => {
    const changeSet = {
      kind: 'pricingkit.changeset', schemaVersion: 3, id: 'p1', createdAt: '2026-12-11T00:00:00.000Z',
      app: { platform: 'google', packageName: 'com.example.app' },
      ops: [{
        id: 'op-1', kind: 'setPrice', platform: 'google',
        target: { product: { platform: 'google', type: 'inapp', productId: 'coins' }, territory: 'US' },
        before: { amount: '0.99', currency: 'USD' }, after: { amount: '1.99', currency: 'USD' }, idempotencyKey: 'x',
      }],
      priceChanges: [{ opId: 'op-1', territory: 'US', classification: 'one-time-product', direction: 'increase', reasons: [], inputs: { effectiveDate: '2026-12-11' } }],
    } as unknown as ChangeSet;
    const summary = summarizeChangeSet(changeSet);
    const row = summary.products[0].ops[0];
    expect(row).toMatchObject({ existingSubscribers: 'one-time-product', existingSubscribersVerified: true });
    expect(row.existingSubscribersFromNoteInputs).toBeUndefined();
    expect(summary.noteMismatches).toEqual([]);
    expect(formatPlanSummary(summary)).toContain('1 op: effective 2026-12-11');
  });

  it('maxIncreaseWithoutConsent refuses the plan before writing it; preserving prices passes', async () => {
    writeSpec([{ product, targets: prices, preserveCurrentPrice: false, consent: { maxIncreaseWithoutConsent: true } }]);
    const r = await plan(appleEnv, ['--json']);
    expect(r.code).toBe(1);
    expect(JSON.parse(r.stdout).error).toMatchObject({ code: 'CONSENT_REQUIRED', message: expect.stringMatching(/1 territories would need existing subscribers' consent; no plan was written:\n\s+apple:subscription:9000000001 DE \(7\.15%\)/) });
    expect(existsSync(join(tmp.dir, 'plan.json'))).toBe(false);
    expect(apple.writes()).toEqual([]);

    // Default preserveCurrentPrice: existing subscribers keep their price, nothing needs consent
    writeSpec([{ product, targets: prices, consent: { maxIncreaseWithoutConsent: true } }]);
    expect((await plan()).code).toBe(2);
    expect(readPlan().priceChanges?.find((n) => n.territory === 'DE')?.classification).toBe('increase-to-new-subscribers-only');
  });
});

describe('plan schema versions', () => {
  it('every plan version is confirmed with the SHA-256 hash: a plan relabelled as version 1 or 2 gains nothing', async () => {
    writeSpec([{ product, targets: { type: 'fixed', prices: { US: '29.99' } } }]);
    expect((await plan()).code).toBe(2);
    const v3 = readPlan();
    expect(v3.schemaVersion).toBe(5);
    const sha = JSON.parse((await run(['diff', 'plan.json', '--json'], { cwd: tmp.dir })).stdout).changeSetHash;
    expect(sha).toMatch(/^[0-9a-f]{32}$/);
    const fnv = fnv1a64(canonicalJson({ app: v3.app, ops: v3.ops }));

    const { priceChanges: _notes, dataFreshness: _data, ...rest } = v3;
    writeFileSync(join(tmp.dir, 'v1.json'), JSON.stringify({ ...rest, schemaVersion: 1 }));
    writeFileSync(join(tmp.dir, 'v2.json'), JSON.stringify({ ...v3, schemaVersion: 2 }));
    for (const file of ['v1.json', 'v2.json']) {
      const diff = await run(['diff', file], { cwd: tmp.dir });
      expect(diff.stdout).toContain(`Plan hash: ${sha}`);
      expect(diff.stdout).not.toContain('FNV');
      expect((await run(['apply', file, '--confirm', fnv, '--allow-base-prices'], { env: appleEnv, cwd: tmp.dir })).code).toBe(1);
    }
    expect(apple.writes()).toEqual([]);
    const applied = await run(['apply', 'v1.json', '--confirm', sha, '--allow-base-prices'], { env: appleEnv, cwd: tmp.dir });
    expect(applied.code).toBe(0);
    writeFileSync(join(tmp.dir, 'v9.json'), JSON.stringify({ ...rest, schemaVersion: 9 }));
    const newer = await run(['diff', 'v9.json', '--json'], { cwd: tmp.dir });
    expect(newer.code).toBe(1);
    expect(JSON.parse(newer.stdout).error.message).toMatch(/written by a newer PricingKit .*; upgrade PricingKit/);
  });
});

describe('proceeds targets', () => {
  it('App Store: the price point whose proceeds are nearest, noted on the op', async () => {
    // The fake's proceeds are 70% of the price: 29.99 -> 20.99
    writeSpec([{ product, targets: { type: 'fixed', prices: { US: '21' } }, measure: 'proceeds' }]);
    expect((await plan()).code).toBe(2);
    const changeSet = readPlan();
    const op = changeSet.ops[0] as BasePriceOp;
    expect(op.after).toMatchObject({ amount: '29.99', proceeds: '20.99' });
    expect(op.note).toBe('target proceeds 21 USD, proceeds 20.99 at price 29.99 (-0.01, 0.0005)');
    expect(changeSet.priceChanges?.[0]).toMatchObject({ target: { measure: 'proceeds', amount: '21' }, proceeds: { after: '20.99' } });
  });

  it('Google Play: estimated proceeds and tax in the notes, never in the op', async () => {
    writeSpec(
      [{ product: { platform: 'google', type: 'subscription', productId: 'pro', basePlanId: 'annual' }, targets: { type: 'fixed', prices: { US: '25.50' } }, measure: 'proceeds', commission: '0.15', consent: { billingPeriod: 'P1Y' } }],
      {},
      { packageName: 'com.example.app' }
    );
    expect((await plan(googleEnv)).code).toBe(2);
    const changeSet = readPlan();
    const op = changeSet.ops[0] as BasePriceOp;
    // 25.50 / 0.85 = 30 USD tax-exclusive; the fake has no tax
    expect(op.after).toEqual({ currency: 'USD', amount: '30' });
    expect(changeSet.priceChanges?.[0]).toMatchObject({ tax: '0', proceeds: { after: '25.5', estimated: true, commission: '0.15' }, classification: 'increase-to-new-subscribers-only', ifMigrated: 'opt-out-possible' });
    const diff = await run(['diff', 'plan.json'], { cwd: tmp.dir });
    expect(diff.stdout).toMatch(/Proceeds\*\s+Tax\*\s+Existing subscribers/);
    expect(diff.stdout).toMatch(/25\.5 \(est\.\)\s+0\s+new subscribers only \(migrating: opt-out possible\)/);
    expect(diff.stdout).toContain('Google Play proceeds are estimates: (price - tax) x (1 - commission), commission 0.15.');
    expect(play.writes()).toEqual([]);
  });
});

describe("Google Play's published price ranges", () => {
  it('raises a territory below the minimum to it (the op sends the minimum) and keeps one above the maximum, both as plan warnings', async () => {
    writeSpec(
      [{ product: { platform: 'google', type: 'subscription', productId: 'pro', basePlanId: 'annual' }, targets: { type: 'fixed', prices: { US: '0.04', GB: '900' } } }],
      {},
      { packageName: 'com.example.app' }
    );
    expect((await plan(googleEnv)).code).toBe(2);
    const changeSet = readPlan();
    const ops = changeSet.ops as BasePriceOp[];
    expect(ops.map((op) => [op.target.territory, op.after])).toEqual([
      ['GB', { currency: 'GBP', amount: '900' }],
      ['US', { currency: 'USD', amount: '0.05' }],
    ]);
    expect(changeSet.skipped ?? []).toEqual([]);
    const us = ops.find((op) => op.target.territory === 'US')!;
    const gb = ops.find((op) => op.target.territory === 'GB')!;
    expect(changeSet.warnings).toContainEqual({ opId: us.id, message: "US: USD 0.04 is below Google Play's minimum of USD 0.05 there; raised to USD 0.05" });
    expect(changeSet.warnings).toContainEqual({ opId: gb.id, message: expect.stringMatching(/^GB: GBP 900 is above Google Play's listed maximum of GBP 810; .*raised limit/) });
    expect(changeSet.dataFreshness?.map((f) => f.id)).toEqual(['playPriceRanges']);
    expect(play.writes()).toEqual([]);
  });

  it('a proceeds target raised to the minimum: the note gives no deviation or proceeds for the lower price', async () => {
    writeSpec(
      [{ product: { platform: 'google', type: 'subscription', productId: 'pro', basePlanId: 'annual' }, targets: { type: 'fixed', prices: { US: '0.03' } }, measure: 'proceeds' }],
      {},
      { packageName: 'com.example.app' }
    );
    expect((await plan(googleEnv)).code).toBe(2);
    const changeSet = readPlan();
    const [us] = changeSet.ops as BasePriceOp[];
    expect(us.after).toEqual({ currency: 'USD', amount: '0.05' });
    expect(us.note).toBe("target proceeds 0.03 USD, price raised to Google Play's minimum 0.05; proceeds not estimated");
    expect(changeSet.warnings).toContainEqual({ opId: us.id, message: expect.stringMatching(/^US: USD 0\.0\d is below Google Play's minimum of USD 0\.05 there; raised to USD 0\.05$/) });
    expect(changeSet.priceChanges?.[0]).not.toHaveProperty('proceeds.after');
  });
});

describe('custom multipliers from CSV', () => {
  const custom = (targets: object) => [{ product, targets: { type: 'strategy', strategy: 'custom', base: { territory: 'US', amount: '24.99' }, ...targets } }];

  it('reads the table from a CSV next to the spec (export columns plus "multiplier")', async () => {
    mkdirSync(join(tmp.dir, 'pricing'));
    writeFileSync(join(tmp.dir, 'pricing', 'm.csv'), 'territory,currency,amount,multiplier\nUS,USD,24.99,1\nDE,EUR,27.99,1.5\nGB,GBP,24.99,\n');
    writeFileSync(join(tmp.dir, 'pricing', 'spec.json'), JSON.stringify({ kind: PRICING_SPEC_KIND, schemaVersion: 1, app: { bundleId: BUNDLE }, products: custom({ multipliersFile: 'm.csv' }) }));
    const r = await run(['plan', '--spec', 'pricing/spec.json', '--out', 'plan.json'], { env: appleEnv, cwd: tmp.dir });
    expect(r.code).toBe(2);
    const ops = readPlan().ops as BasePriceOp[];
    // DE: 24.99 USD x 1.5 in EUR, snapped; GB has no multiplier and isn't priced; US is already at 24.99
    expect(ops.map((o) => o.target.territory)).toEqual(['DE']);
  });

  it('fills listed territories the table leaves out from PPP (static index) and lists them in a plan warning', async () => {
    writeSpec(custom({ multipliers: { DE: '1.5' }, territories: ['DE', 'GB'] }));
    const r = await run(['plan', '--spec', 'spec.json', '--out', 'plan.json'], { env: appleEnv, cwd: tmp.dir });
    expect(r.code).toBe(2);
    const p = readPlan();
    expect((p.ops as BasePriceOp[]).map((o) => o.target.territory).sort()).toEqual(['DE', 'GB']);
    expect(p.skipped ?? []).toEqual([]);
    const warning = (p.warnings as Array<{ opId: string; message: string }>).find((w) => /custom table/.test(w.message));
    expect(warning).toEqual({ opId: '-', message: expect.stringMatching(/no multiplier in the custom table for GB; priced with their PPP multiplier relative to US \(static index\), in table units: GB \d/) });
  });

  it('refuses a CSV outside the working directory, a bad table, or both forms', async () => {
    writeSpec(custom({ multipliersFile: '../m.csv' }));
    expect((await plan(appleEnv, ['--json'])).stdout).toMatch(/multipliersFile: a relative \.csv path/);
    writeSpec(custom({ multipliersFile: 'm.txt' }));
    expect((await plan(appleEnv, ['--json'])).stdout).toMatch(/a relative \.csv path/);
    writeFileSync(join(tmp.dir, 'm.csv'), 'territory,multiplier\nGB,lots\n');
    writeSpec(custom({ multipliersFile: 'm.csv' }));
    const bad = JSON.parse((await plan(appleEnv, ['--json'])).stdout).error;
    expect(bad).toMatchObject({ code: 'INVALID_SPEC', message: expect.stringMatching(/line 2: the multiplier must be a plain decimal/) });
    expect(bad.message).not.toContain('lots');
    expect(bad.message).not.toContain('GB');
    // A regular file of at most 1 MB
    mkdirSync(join(tmp.dir, 'dir.csv'));
    writeSpec(custom({ multipliersFile: 'dir.csv' }));
    expect((await plan(appleEnv, ['--json'])).stdout).toMatch(/dir\.csv is not a regular file/);
    writeFileSync(join(tmp.dir, 'big.csv'), `territory,multiplier\n${'GB,1\n'.repeat(250_001)}`);
    writeSpec(custom({ multipliersFile: 'big.csv' }));
    expect((await plan(appleEnv, ['--json'])).stdout).toMatch(/big\.csv is larger than 1000000 bytes/);
    writeSpec(custom({ multipliersFile: 'm.csv', multipliers: { GB: '1' } }));
    expect((await plan(appleEnv, ['--json'])).stdout).toMatch(/give multipliers or multipliersFile, not both/);
    writeSpec(custom({ multipliersFile: 'missing.csv' }));
    expect((await plan(appleEnv, ['--json'])).stdout).toMatch(/can't read missing\.csv/);
    expect(appleApiRequest).not.toHaveBeenCalled();
  });

  it('a file whose name starts with ".." is inside the working directory', async () => {
    writeFileSync(join(tmp.dir, '..x.csv'), 'territory,multiplier\nDE,1.5\n');
    writeSpec(custom({ multipliersFile: '..x.csv' }));
    expect((await plan()).code).toBe(2);
  });

  it('inline multipliers work in YAML specs', async () => {
    writeFileSync(join(tmp.dir, 'spec.yaml'), `kind: pricingkit.spec\nschemaVersion: 1\napp: { bundleId: ${BUNDLE} }\nproducts:\n  - product: { platform: apple, type: subscription, id: "${SUB_ID}" }\n    targets: { type: strategy, strategy: custom, base: { territory: US, amount: 24.99 }, multipliers: { DE: 1.50 } }\n`);
    expect((await run(['plan', '--spec', 'spec.yaml', '--out', 'plan.json'], { env: appleEnv, cwd: tmp.dir })).code).toBe(2);
  });
});

describe('reference data freshness', () => {
  const ppp = (extra: object = {}) => [{ product, targets: { type: 'strategy', strategy: 'ppp', base: { territory: 'US', amount: '24.99' }, ...extra } }];

  it('records the data used and its age; PPP data from 2024 is past the cap in 2030 and priced anyway, with warnings (PRI-211)', async () => {
    writeSpec(ppp());
    const r = await plan(appleEnv, ['--json']);
    expect(r.code).toBe(2);
    const changeSet = parseChangeSet(r.stdout);
    expect(changeSet.ops.length).toBeGreaterThan(0);
    expect(changeSet.skipped?.filter((s) => s.reason === 'STALE_REFERENCE_DATA') ?? []).toEqual([]);
    expect(changeSet.dataFreshness?.map((f) => `${f.id}:${f.stale}`)).toEqual(['ppp:true', 'fallbackExchangeRates:true']);
    expect(changeSet.dataFreshness?.[0].message).toMatch(/; used past the PPP staleness limit \(pppStaleness\) for apple:subscription:\S+ [A-Z]{2}(, [A-Z]{2})*$/);
    expect(changeSet.warnings?.map((w) => w.message)).toEqual(
      expect.arrayContaining([expect.stringMatching(/^Reference data: PPP index/), expect.stringMatching(/^[A-Z]{2}: PPP data from 2024 is 6 years old .*; priced with it anyway \(no skips\)$/)])
    );
    const text = await run(['diff', 'plan.json'], { cwd: tmp.dir });
    expect(text.stdout).toMatch(/Reference data:\n\s+STALE PPP index \(World Bank PA\.NUS\.PPP, static\): as of 2024-12-31/);
  });

  it("a custom table's PPP fills record the PPP index's age (a full table doesn't), and refuseStale applies to them", async () => {
    const custom = (multipliers: object) => [{ product, targets: { type: 'strategy', strategy: 'custom', base: { territory: 'US', amount: '24.99' }, territories: ['DE', 'GB'], multipliers } }];
    writeSpec(custom({ DE: '1.5' }));
    const filled = parseChangeSet((await plan(appleEnv, ['--json'])).stdout);
    expect(filled.skipped ?? []).toEqual([]);
    expect(filled.dataFreshness?.map((f) => `${f.id}:${f.stale}`)).toContain('ppp:true');
    expect(filled.warnings?.map((w) => w.message)).toEqual(
      expect.arrayContaining([expect.stringMatching(/^Reference data: PPP index/), expect.stringMatching(/^GB: PPP data from \d{4} is \d+ years old .*the PPP fill uses it anyway/)])
    );
    writeSpec(custom({ DE: '1.5', GB: '1' }));
    const full = parseChangeSet((await plan(appleEnv, ['--json'])).stdout);
    expect(full.dataFreshness?.map((f) => f.id)).not.toContain('ppp');
    writeSpec(custom({ DE: '1.5' }), { freshness: { refuseStale: true } });
    const refused = await plan(appleEnv, ['--json']);
    expect(JSON.parse(refused.stdout).error.code).toBe('STALE_REFERENCE_DATA');
  });

  it('PPP data past the pppStaleness limit marks the PPP entry stale even within its maxAgeDays, so refuseStale refuses (PRI-211)', async () => {
    writeSpec(ppp({ territories: ['US', 'GB'], exchangeRates: { USD: '1', GBP: '0.8', EUR: '0.9' }, exchangeRatesAsOf: '2029-12-30' }), { freshness: { maxAgeDays: { ppp: 5000 } } });
    const planned = parseChangeSet((await plan(appleEnv, ['--json'])).stdout);
    expect(planned.dataFreshness?.find((f) => f.id === 'ppp')).toMatchObject({ stale: true, message: expect.stringMatching(/used past the PPP staleness limit/) });
    writeSpec(ppp({ territories: ['US', 'GB'], exchangeRates: { USD: '1', GBP: '0.8', EUR: '0.9' }, exchangeRatesAsOf: '2029-12-30', pppStaleness: { maxAgeYears: 10 } }), { freshness: { refuseStale: true, maxAgeDays: { ppp: 5000 } } });
    expect((await plan()).code).toBe(2);
    writeSpec(ppp({ territories: ['US', 'GB'], exchangeRates: { USD: '1', GBP: '0.8', EUR: '0.9' }, exchangeRatesAsOf: '2029-12-30' }), { freshness: { refuseStale: true, maxAgeDays: { ppp: 5000 } } });
    const refused = await plan(appleEnv, ['--json']);
    expect(refused.code).toBe(1);
    expect(JSON.parse(refused.stdout).error.code).toBe('STALE_REFERENCE_DATA');
  });

  it('ppp-household records the household index (not the GDP one), and its own past-limit territories make it stale (PRI-260)', async () => {
    const household = (extra: object = {}) => ppp({ strategy: 'ppp-household', territories: ['US', 'GB'], exchangeRates: { USD: '1', GBP: '0.8', EUR: '0.9' }, exchangeRatesAsOf: '2029-12-30', ...extra });
    writeSpec(household(), { freshness: { maxAgeDays: { pppHousehold: 5000 } } });
    const planned = await plan(appleEnv, ['--json']);
    expect(planned.code).toBe(2);
    const changeSet = parseChangeSet(planned.stdout);
    expect(changeSet.ops.length).toBeGreaterThan(0);
    expect(changeSet.dataFreshness?.map((f) => f.id)).toEqual(['pppHousehold', 'exchangeRates']);
    // 2025 data is 5 years old in 2030: past the 3-year cap, priced anyway, the entry marked stale
    expect(changeSet.dataFreshness?.[0]).toMatchObject({ stale: true, message: expect.stringMatching(/^Household consumption PPP index .*used past the PPP staleness limit \(pppStaleness\) for apple:subscription:\S+ GB, US$/) });
    writeSpec(household(), { freshness: { refuseStale: true, maxAgeDays: { pppHousehold: 5000 } } });
    expect(JSON.parse((await plan(appleEnv, ['--json'])).stdout).error.code).toBe('STALE_REFERENCE_DATA');
    writeSpec(household({ pppStaleness: { maxAgeYears: 10 } }), { freshness: { refuseStale: true, maxAgeDays: { pppHousehold: 5000 } } });
    expect((await plan()).code).toBe(2);
  });

  it('refuseStale stops the plan; larger limits and spec rates with a date pass', async () => {
    writeSpec(ppp(), { freshness: { refuseStale: true } });
    const refused = await plan(appleEnv, ['--json']);
    expect(refused.code).toBe(1);
    expect(JSON.parse(refused.stdout).error.code).toBe('STALE_REFERENCE_DATA');
    expect(existsSync(join(tmp.dir, 'plan.json'))).toBe(false);

    writeSpec(ppp({ strategy: 'direct', exchangeRates: { GBP: '0.8', EUR: '0.9' }, exchangeRatesAsOf: '2029-12-30' }), { freshness: { refuseStale: true } });
    const ok = await plan();
    expect(ok.code).toBe(2);
    expect(readPlan().dataFreshness).toEqual([expect.objectContaining({ id: 'exchangeRates', asOf: '2029-12-30', ageDays: 2, stale: false })]);
  });

  // The App Store threshold table (transcribed 2026-10-27, 180 days) decides consent once existing subscribers move
  it('records the App Store threshold table when an increase moves existing subscribers', async () => {
    const raise = { type: 'fixed', prices: { US: '34.99' } };
    writeSpec([{ product, targets: raise, preserveCurrentPrice: false, consent: { billingPeriod: 'P1Y' } }]);
    expect((await plan()).code).toBe(2);
    const changeSet = readPlan();
    expect(changeSet.dataFreshness).toEqual([
      expect.objectContaining({ id: 'priceIncreaseThresholds', asOf: '2026-10-27', maxAgeDays: 180, stale: true }),
    ]);
    expect(changeSet.warnings?.map((w) => w.message)).toEqual(expect.arrayContaining([expect.stringMatching(/^Reference data: App Store price increase thresholds/)]));

    writeSpec([{ product, targets: raise, preserveCurrentPrice: false, consent: { maxIncreaseWithoutConsent: true } }], { freshness: { refuseStale: true } });
    const refused = await plan(appleEnv, ['--json']);
    expect(refused.code).toBe(1);
    expect(JSON.parse(refused.stdout).error.code).toBe('STALE_REFERENCE_DATA');

    writeSpec([{ product, targets: raise, preserveCurrentPrice: false }], { freshness: { refuseStale: true, maxAgeDays: { priceIncreaseThresholds: 2000 } } });
    expect((await plan()).code).toBe(2);
    expect(readPlan().dataFreshness).toEqual([expect.objectContaining({ id: 'priceIncreaseThresholds', stale: false })]);

    // Existing subscribers keep their price: the table isn't read
    writeSpec([{ product, targets: raise }], { freshness: { refuseStale: true } });
    expect((await plan()).code).toBe(2);
    expect(readPlan().dataFreshness).toBeUndefined();
  });

  it('records the fallback rates when a Play migration check converted 17 US cents a day with them', async () => {
    const sub = { platform: 'google', type: 'subscription', productId: 'pro', basePlanId: 'annual' };
    writeSpec([{ product: sub, targets: { type: 'fixed', prices: { GB: '29.99' } }, consent: { billingPeriod: 'P1Y' } }], {}, { packageName: 'com.example.app' });
    expect((await plan(googleEnv)).code).toBe(2);
    const changeSet = readPlan();
    expect(changeSet.priceChanges?.[0]).toMatchObject({ territory: 'GB', classification: 'increase-to-new-subscribers-only' });
    // Play prices are also checked against Google's published price ranges
    expect(changeSet.dataFreshness).toEqual([
      expect.objectContaining({ id: 'fallbackExchangeRates', asOf: '2026-02-01', stale: true }),
      expect.objectContaining({ id: 'playPriceRanges', asOf: '2026-12-14' }),
    ]);

    // USD needs no rate
    writeSpec([{ product: sub, targets: { type: 'fixed', prices: { US: '34.99' } }, consent: { billingPeriod: 'P1Y' } }], {}, { packageName: 'com.example.app' });
    expect((await plan(googleEnv)).code).toBe(2);
    expect(readPlan().dataFreshness?.map((f) => f.id)).toEqual(['playPriceRanges']);
  });
});

describe('includeLocalTax (PRI-265)', () => {
  const playProduct = { platform: 'google', type: 'subscription', productId: 'pro', basePlanId: 'annual' };
  const strategy = (extra: object = {}) => [
    { product: playProduct, targets: { type: 'strategy', strategy: 'direct', base: { territory: 'US', amount: '29.99' }, rounding: 'none', exchangeRates: { GBP: '0.8' }, exchangeRatesAsOf: '2026-12-30', includeLocalTax: true, ...extra } },
  ];

  it("prices GB with Play's own tax factor, read with its conversion, and records it in the notes (not the hash)", async () => {
    play.taxRates = { GB: 0.2 };
    writeSpec(strategy(), {}, { packageName: 'com.example.app' });
    expect((await plan(googleEnv)).code).toBe(2);
    const changeSet = readPlan();
    const gb = (changeSet.ops as BasePriceOp[]).find((op) => op.target.territory === 'GB')!;
    // 29.99 USD at 0.8 = GBP 23.99 without; x 1.2 (GB tax over US's none) = GBP 28.79
    expect(gb.after).toEqual({ currency: 'GBP', amount: '28.79' });
    const note = changeSet.priceChanges?.find((n) => n.territory === 'GB');
    expect(note?.inputs?.localTax).toEqual({ factor: '1.2', source: 'google-play', readAt: changeSet.createdAt, withoutLocalTax: '23.99' });
    expect(play.writes()).toEqual([]);
    const diff = await run(['diff', 'plan.json'], { cwd: tmp.dir });
    expect(diff.stdout).toMatch(/GB: local tax x1\.2 \(Google Play's tax figures, read [^)]+\), GBP 23\.99 without it/);
  });

  it('a region Play gives no tax figure for is priced without it, with a warning', async () => {
    writeSpec(strategy(), {}, { packageName: 'com.example.app' });
    // Play leaves GB's tax out of its conversion
    googlePlayFetch.mockImplementation(async (...args: Parameters<FakePlay['handle']>) => {
      const r = (await play.handle(...args)) as { convertedRegionPrices?: Record<string, { taxAmount?: unknown }> };
      if (r?.convertedRegionPrices?.GB) delete r.convertedRegionPrices.GB.taxAmount;
      return r;
    });
    expect((await plan(googleEnv)).code).toBe(2);
    const changeSet = readPlan();
    const gb = (changeSet.ops as BasePriceOp[]).find((op) => op.target.territory === 'GB')!;
    expect(gb.after).toEqual({ currency: 'GBP', amount: '23.99' });
    expect(changeSet.warnings).toContainEqual({ opId: gb.id, message: expect.stringContaining('GB: no tax figure') });
    expect(changeSet.priceChanges?.find((n) => n.territory === 'GB')?.inputs?.localTax).toBeUndefined();
  });

  it('refuses includeLocalTax with measure "proceeds" before reading anything', async () => {
    writeSpec([{ ...strategy()[0], measure: 'proceeds' }], {}, { packageName: 'com.example.app' });
    const r = await plan(googleEnv, ['--json']);
    expect(r.code).toBe(1);
    expect(r.stdout).toContain('LOCAL_TAX_WITH_PROCEEDS');
    expect(play.calls).toEqual([]);
  });
});
