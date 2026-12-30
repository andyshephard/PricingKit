// The CLI with strategy-priced offers (PRI-257), end to end against the
// stateful Play fake: an offer plan spec with a custom strategy and a
// multipliersFile, the plan's dataFreshness, and diff showing how it was
// priced. The Play client is mocked: nothing leaves the process.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const googlePlayFetch = vi.fn();
vi.mock('@/lib/google-play/client', () => ({ googlePlayFetch: (...args: unknown[]) => googlePlayFetch(...args) }));

import { FakePlayOffers, PKG, PRODUCT } from '@/lib/adapters/__tests__/fake-play-offers';
import { parseChangeSet, type PlayOfferOp } from '@/lib/pricing';
import { run, tempDir, throwawayRsaPem } from './fixtures';

let store: FakePlayOffers;
let env: Record<string, string>;
let tmp: ReturnType<typeof tempDir>;

const annual = { platform: 'google', type: 'subscription', productId: PRODUCT, basePlanId: 'annual' };
const spec = (pricing: unknown) => ({
  kind: 'pricingkit.offerPlanSpec',
  schemaVersion: 1,
  app: { packageName: PKG },
  offers: [
    {
      id: 'annual-strategy',
      kind: 'play.offer',
      productRef: annual,
      mode: 'PAY_UP_FRONT',
      duration: 'P1Y',
      pricing,
      eligibility: { type: 'play.targeting', rule: { type: 'developerDetermined' } },
      territories: 'all',
      syncWithBase: false,
    },
  ],
});

beforeEach(async () => {
  store = new FakePlayOffers();
  googlePlayFetch.mockReset();
  googlePlayFetch.mockImplementation(store.handle);
  env = {
    GOOGLE_SERVICE_ACCOUNT_JSON: JSON.stringify({
      type: 'service_account',
      client_email: 'robot@example-project.iam.gserviceaccount.com',
      private_key_id: 'abcdef0123456789',
      private_key: await throwawayRsaPem(),
    }),
  };
  tmp = tempDir();
});
afterEach(() => tmp.cleanup());

describe('pricingkit plan and diff with a strategy-priced offer', () => {
  it('reads the custom table from multipliersFile, fills the rest from PPP, records the reference data and shows it in diff', async () => {
    writeFileSync(join(tmp.dir, 'm.csv'), 'territory,multiplier\nUS,1\nGB,0.8\n');
    writeFileSync(join(tmp.dir, 'offers.json'), JSON.stringify(spec({ type: 'strategy', strategy: 'custom', base: { territory: 'US', amount: '29.99' }, multipliersFile: 'm.csv' })));
    const r = await run(['plan', '--spec', 'offers.json', '--out', 'plan.json'], { env, cwd: tmp.dir });
    expect(r.stderr).toMatch(/store requests used/);
    expect(r.code).toBe(2);
    const plan = parseChangeSet(readFileSync(join(tmp.dir, 'plan.json'), 'utf8'));
    const op = plan.ops[0] as PlayOfferOp;
    expect(op.kind).toBe('createOffer');
    expect(Object.keys(op.after!.phases[0].regions).sort()).toEqual(['GB', 'JP', 'US']);
    expect(op.after!.phases[0].regions.US).toEqual({ type: 'price', currency: 'USD', amount: '29.99' });
    // JP isn't in the table: priced with its PPP multiplier, so PPP joins the reference data
    expect((plan.dataFreshness ?? []).map((f) => f.id).sort()).toEqual(expect.arrayContaining(['fallbackExchangeRates', 'ppp']));
    const messages = (plan.warnings ?? []).map((w) => w.message).join('\n');
    expect(messages).toMatch(/Priced by the custom strategy from US 29\.99 \(multipliers: the custom multiplier table; rounding nearest-99\)/);
    expect(messages).toMatch(/PPP fill \(not in the custom table.*\): JP x/);

    const diff = await run(['diff', 'plan.json'], { env: {}, cwd: tmp.dir });
    expect(diff.code).toBe(2);
    expect(diff.stdout).toMatch(/Priced by the custom strategy from US 29\.99/);
    expect(diff.stdout).toMatch(/PPP fill/);
  });

  it('refuses a multipliersFile outside the working directory', async () => {
    writeFileSync(join(tmp.dir, 'offers.json'), JSON.stringify(spec({ type: 'strategy', strategy: 'custom', base: { territory: 'US', amount: '29.99' }, multipliersFile: '../m.csv' })));
    const r = await run(['plan', '--spec', 'offers.json', '--out', 'plan.json', '--json'], { env, cwd: tmp.dir });
    expect(r.code).toBe(1);
    expect(r.stdout).toMatch(/offers\.0\.pricing\.multipliersFile: a relative \.csv path/);
  });
});
