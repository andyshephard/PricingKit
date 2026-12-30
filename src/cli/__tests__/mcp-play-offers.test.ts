// pricingkit mcp with Google Play offers: the offers / plan / diff tools return
// offer start and end times, and offer_schedule plans a time change (typed,
// checked arguments; a request id; no confirm hash). The Play client is
// mocked with the stateful fake: nothing leaves the process.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const googlePlayFetch = vi.fn();
vi.mock('@/lib/google-play/client', () => ({ googlePlayFetch: (...args: unknown[]) => googlePlayFetch(...args) }));

import { endingOfferResource, FakePlayOffers, PKG, PRODUCT } from '@/lib/adapters/__tests__/fake-play-offers';
import { changeSetHash, parseChangeSet } from '@/lib/pricing';
import { McpServer } from '../mcp';
import { tempDir, throwawayRsaPem } from './fixtures';

let store: FakePlayOffers;
let tmp: ReturnType<typeof tempDir>;
let server: McpServer;
let nextId = 0;

async function tool(name: string, args: Record<string, unknown>) {
  const r = (await server.handle({ jsonrpc: '2.0', id: ++nextId, method: 'tools/call', params: { name, arguments: args } })) as {
    result?: { content: Array<{ text: string }>; structuredContent?: { exitCode?: number; result?: Record<string, unknown> }; isError?: boolean };
    error?: { code: number; message: string };
  };
  return r;
}

const scheduleArgs = { packageName: PKG, subscription: PRODUCT, basePlan: 'annual', offer: 'annual-half-off', out: 'schedule.json' };

beforeEach(async () => {
  store = new FakePlayOffers();
  googlePlayFetch.mockReset();
  googlePlayFetch.mockImplementation(store.handle);
  store.seed('annual', endingOfferResource('2030-06-30T00:00:00Z', '2029-12-01T00:00:00Z'));
  tmp = tempDir();
  const env = {
    GOOGLE_SERVICE_ACCOUNT_JSON: JSON.stringify({
      type: 'service_account',
      client_email: 'robot@example-project.iam.gserviceaccount.com',
      private_key_id: 'abcdef0123456789',
      private_key: await throwawayRsaPem(),
    }),
  };
  server = new McpServer({ cwd: tmp.dir, env, now: () => new Date('2030-01-01T00:00:00Z') });
});
afterEach(() => tmp.cleanup());

describe('MCP with Google Play offer start and end times', () => {
  it('offers returns the times in its JSON', async () => {
    const r = await tool('offers', { packageName: PKG, subscription: PRODUCT, basePlan: 'annual' });
    expect(r.result!.isError).toBeFalsy();
    const offers = (r.result!.structuredContent!.result as { offers: Array<{ play: { offer: Record<string, unknown> } }> }).offers;
    expect(offers[0].play.offer).toMatchObject({ startTime: '2029-12-01T00:00:00Z', endTime: '2030-06-30T00:00:00Z' });
  });

  it('offer_schedule writes a one-op plan without its hash; diff returns the time change; apply_command needs no extra flag', async () => {
    const r = await tool('offer_schedule', { ...scheduleArgs, endTime: '2030-09-30T00:00:00Z', startTime: 'none' });
    expect(r.result!.isError).toBeFalsy();
    expect(r.result!.structuredContent!.exitCode).toBe(2);
    const text = JSON.stringify(r.result);
    const plan = parseChangeSet(readFileSync(join(tmp.dir, 'schedule.json'), 'utf8'));
    expect(text).not.toContain(changeSetHash(plan));
    expect(plan.ops).toMatchObject([{ kind: 'updateOffer', before: { startTime: '2029-12-01T00:00:00Z', endTime: '2030-06-30T00:00:00Z' }, after: { endTime: '2030-09-30T00:00:00Z' } }]);
    expect(store.writes()).toEqual([]);

    const diff = await tool('diff', { plan: 'schedule.json' });
    const playOffers = (diff.result!.structuredContent!.result as { playOffers: Array<Record<string, unknown>> }).playOffers;
    expect(playOffers[0]).toMatchObject({
      startTimeBefore: '2029-12-01T00:00:00Z',
      endTimeBefore: '2030-06-30T00:00:00Z',
      endTime: '2030-09-30T00:00:00Z',
      timeChanges: ['startTime: 2029-12-01T00:00:00Z -> none', 'endTime: 2030-06-30T00:00:00Z -> 2030-09-30T00:00:00Z'],
    });
    expect(playOffers[0]).not.toHaveProperty('startTime');

    const command = await tool('apply_command', { plan: 'schedule.json' });
    expect(command.result!.structuredContent).toMatchObject({ command: 'pricingkit apply schedule.json', requiredFlags: [] });
  });

  it('plan returns the times of an offer plan in its JSON', async () => {
    writeFileSync(
      join(tmp.dir, 'offers.yaml'),
      [
        'kind: pricingkit.offerPlanSpec',
        'schemaVersion: 1',
        'app: { packageName: com.example.app }',
        'offers:',
        '  - id: annual-half-off',
        '    kind: play.offer',
        '    productRef: { platform: google, type: subscription, productId: com.example.pro, basePlanId: annual }',
        '    mode: PAY_UP_FRONT',
        '    duration: P1Y',
        '    pricing: { type: play.relativeDiscount, fraction: "0.5" }',
        '    eligibility: { type: play.targeting, rule: { type: developerDetermined } }',
        '    tags: [rc-customer-center, rc-ignore-offer]',
        '    territories: all',
        '    syncWithBase: false',
        '    endTime: 2030-12-31T00:00:00Z',
        '',
      ].join('\n')
    );
    const r = await tool('plan', { spec: 'offers.yaml', out: 'plan.json' });
    expect(r.result!.isError).toBeFalsy();
    const entries = (r.result!.structuredContent!.result as { entries: Array<{ play: Record<string, unknown> }> }).entries;
    expect(entries[0].play).toMatchObject({ endTime: '2030-12-31T00:00:00Z', before: { endTime: '2030-06-30T00:00:00Z' }, timeChanges: ['endTime: 2030-06-30T00:00:00Z -> 2030-12-31T00:00:00Z'] });
  });

  it('checks offer_schedule arguments before reading anything: timestamp format, no leading "-", known keys, a request id', async () => {
    for (const bad of [
      { ...scheduleArgs, endTime: '2030-09-30' },
      { ...scheduleArgs, endTime: 'tomorrow' },
      { ...scheduleArgs, endTime: '-x' },
      { ...scheduleArgs, offer: '--force' },
      { ...scheduleArgs, endTime: '2030-09-30T00:00:00Z', confirm: 'x' },
    ]) {
      const r = await tool('offer_schedule', bad);
      expect(r.error ?? r.result!.isError).toBeTruthy();
    }
    const missing = await tool('offer_schedule', { ...scheduleArgs, offer: undefined });
    expect(missing.error ?? missing.result!.isError).toBeTruthy();
    expect(googlePlayFetch).not.toHaveBeenCalled();
    // Sent as a notification it is refused: it writes a file
    const params = { name: 'offer_schedule', arguments: { ...scheduleArgs, endTime: '2030-09-30T00:00:00Z' } };
    expect(await server.handle({ jsonrpc: '2.0', method: 'tools/call', params })).toBeUndefined();
    expect(existsSync(join(tmp.dir, 'schedule.json'))).toBe(false);
    expect(googlePlayFetch).not.toHaveBeenCalled();
  });
});
