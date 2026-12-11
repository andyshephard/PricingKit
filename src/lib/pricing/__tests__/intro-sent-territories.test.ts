// A resumed introductory offer create claims only territories this run sent.
// An identical intro offer someone else made in another territory must never
// be adopted into createdIds, or undo (with --force-delete) would delete it.
import { describe, it, expect } from 'vitest';
import { applyChangeSet, buildUndoChangeSet, planOfferChanges, type ApplyRun, type OfferOp, type PlatformAdapter } from '..';

const product = { platform: 'apple', type: 'subscription', id: '9200000001' } as const;
const app = { bundleId: 'com.example.app' };
const NOW = '2030-01-01T00:00:00Z';
const base = {
  product,
  capturedAt: NOW,
  territories: {
    US: { territory: 'US', currency: 'USD', current: { currency: 'USD', amount: '59.99', pricePointId: 'us-5999' } },
    GB: { territory: 'GB', currency: 'GBP', current: { currency: 'GBP', amount: '49.99', pricePointId: 'gb-4999' } },
    JP: { territory: 'JP', currency: 'JPY', current: { currency: 'JPY', amount: '9800', pricePointId: 'jp-9800' } },
  },
};
const ladders = {
  US: { currency: 'USD', points: [{ id: 'us-2999', customerPrice: '29.99' }, { id: 'us-5999', customerPrice: '59.99' }] },
  GB: { currency: 'GBP', points: [{ id: 'gb-2499', customerPrice: '24.99' }, { id: 'gb-4999', customerPrice: '49.99' }] },
  JP: { currency: 'JPY', points: [{ id: 'jp-4900', customerPrice: '4900' }, { id: 'jp-9800', customerPrice: '9800' }] },
};

function introPlan(territories: string[]) {
  return planOfferChanges({
    app,
    createdAt: NOW,
    id: 'p',
    today: '2030-01-01',
    inputs: [
      {
        spec: {
          id: 'intro',
          productRef: product,
          kind: 'apple.intro',
          mode: 'PAY_UP_FRONT',
          duration: 'P1Y',
          pricing: { type: 'percentOfCurrent', percent: '50', basis: 'totalOverDuration', snap: 'nearest' },
          territories,
          syncWithBase: false,
        } as never,
        billingPeriod: 'P1Y',
        base: base as never,
        ladders: ladders as never,
        existing: [],
      },
    ],
  });
}

/**
 * Like AppleAdapter.applyIntro: one POST per pending territory, in order; stops at the first error.
 * `failAt` is the call's position (1-based) of the territory refused on the first call; when some
 * territories were written first, the error carries a partialResponse like the real adapter's.
 */
function sequentialStore(op: OfferOp, failAt: number, partial: 'adapter' | 'none' = 'adapter') {
  const store: Array<Record<string, unknown>> = [];
  const resource = (territory: string, id: string) => ({
    kind: 'apple.intro', storeId: id, key: op.target.offer.key, mode: op.after!.mode, duration: op.after!.duration,
    periods: op.after!.periods, schedule: op.after!.schedule ?? {}, prices: { [territory]: op.after!.prices[territory] }, storeRefs: { [territory]: id },
  });
  const posted: string[] = [];
  let calls = 0;
  const adapter = {
    platform: 'apple',
    fetchState: async () => base,
    resolvePricePoints: async () => ({ resolved: {}, unresolved: {} }),
    apply: async () => ({}),
    inverse: () => ({ notReversible: 'x' }),
    fetchOffers: async () => store,
    applyOffer: async (_op: unknown, ctx: { pending?: string[] }) => {
      calls++;
      const ids: Record<string, string> = {};
      const done: string[] = [];
      for (const [i, t] of (ctx.pending ?? []).entries()) {
        posted.push(t);
        if (calls === 1 && i + 1 === failAt) {
          const error = Object.assign(new Error('Apple refused (409)'), { status: 409 });
          if (done.length > 0 && partial === 'adapter') Object.assign(error, { partialResponse: { territories: done.length, createdIds: { ...ids }, sentTerritories: [...done, t] } });
          throw error;
        }
        store.push(resource(t, `NEW-${t}`));
        ids[t] = `NEW-${t}`;
        done.push(t);
      }
      return { territories: done.length, createdIds: ids };
    },
  } as unknown as PlatformAdapter;
  return { store, adapter, posted, resource };
}

describe('sentTerritories after an intro create stopped early', () => {
  it('records only the territories actually sent, so a hand-made offer in an unsent territory is never adopted', async () => {
    const { changeSet, hash } = introPlan(['GB', 'US']);
    const op = changeSet.ops[0] as OfferOp;
    const { store, adapter, posted, resource } = sequentialStore(op, 1);

    const pass1 = await applyChangeSet(changeSet, { adapter, confirm: hash, now: () => NOW });
    expect(pass1.ops[0].status).toBe('failed');
    expect(posted).toEqual(['GB']); // US was never sent
    expect(pass1.ops[0].response?.sentTerritories).toEqual(['GB']);

    // Someone finishes the offer by hand in US
    store.push(resource('US', 'PRE-US'));
    const pass2 = await applyChangeSet(changeSet, { adapter, confirm: hash, run: pass1 as ApplyRun, now: () => NOW });
    expect(pass2.ops[0].response?.createdIds).toEqual({ GB: 'NEW-GB' });

    const undo = buildUndoChangeSet(changeSet, pass2, { createdAt: '2030-01-02T00:00:00Z' });
    expect(JSON.stringify(undo.ops)).not.toContain('PRE-US');
  });

  it('after a partial write, records the written territories and the one that failed, not the rest', async () => {
    const { changeSet, hash } = introPlan(['GB', 'JP', 'US']);
    const op = changeSet.ops[0] as OfferOp;
    const { store, adapter, posted, resource } = sequentialStore(op, 2);

    const pass1 = await applyChangeSet(changeSet, { adapter, confirm: hash, now: () => NOW });
    expect(posted).toEqual(['GB', 'JP']);
    expect(pass1.ops[0].response).toMatchObject({ createdIds: { GB: 'NEW-GB' }, sentTerritories: ['GB', 'JP'] });

    // JP's refused create took effect after all; US is made by hand
    store.push(resource('JP', 'LATE-JP'), resource('US', 'PRE-US'));
    const pass2 = await applyChangeSet(changeSet, { adapter, confirm: hash, run: pass1 as ApplyRun, now: () => NOW });
    expect(pass2.ops[0].response?.createdIds).toEqual({ GB: 'NEW-GB', JP: 'LATE-JP' });
    expect(pass2.ops[0].response?.foundOnResume).toEqual(['JP']);
    expect(pass2.ops[0].response?.sentTerritories).toEqual(['GB', 'JP']);

    const undo = buildUndoChangeSet(changeSet, pass2, { createdAt: '2030-01-02T00:00:00Z' });
    expect(JSON.stringify(undo.ops)).not.toContain('PRE-US');
    expect(JSON.stringify(undo.ops)).toContain('LATE-JP');
  });

  it('a partial failure that does not say what it sent counts the written territories and the next one', async () => {
    const { changeSet, hash } = introPlan(['GB', 'JP', 'US']);
    const op = changeSet.ops[0] as OfferOp;
    const { adapter } = sequentialStore(op, 2, 'none');
    // An error saying only how many territories were written (e.g. a run log from an older adapter)
    const applyOffer = adapter.applyOffer!.bind(adapter);
    adapter.applyOffer = async (o, ctx) => {
      try {
        return await applyOffer(o, ctx);
      } catch (error) {
        throw Object.assign(error as Error, { partialResponse: { territories: 1, createdIds: { GB: 'NEW-GB' } } });
      }
    };
    const pass1 = await applyChangeSet(changeSet, { adapter, confirm: hash, now: () => NOW });
    expect(pass1.ops[0].response?.sentTerritories).toEqual(['GB', 'JP']);
  });

  it('keeps every pending territory recorded while the send is in flight (a crash counts them all)', async () => {
    const { changeSet, hash } = introPlan(['GB', 'JP', 'US']);
    const op = changeSet.ops[0] as OfferOp;
    const { adapter } = sequentialStore(op, 0);
    const saved: unknown[] = [];
    let inFlight: unknown;
    const applyOffer = adapter.applyOffer!.bind(adapter);
    adapter.applyOffer = async (o, ctx) => {
      inFlight = saved.at(-1);
      return applyOffer(o, ctx);
    };
    const run = await applyChangeSet(changeSet, {
      adapter,
      confirm: hash,
      now: () => NOW,
      onUpdate: async (r) => {
        saved.push(JSON.parse(JSON.stringify(r.ops[0].response ?? null)));
      },
    });
    expect(inFlight).toMatchObject({ sentTerritories: ['GB', 'JP', 'US'] });
    expect(run.ops[0]).toMatchObject({ status: 'ok', response: { sentTerritories: ['GB', 'JP', 'US'] } });
  });
});
