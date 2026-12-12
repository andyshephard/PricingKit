// The daily Cron Trigger's work (cloudflare-worker.ts `scheduled`): the
// exchange-rate snapshot and the IMF WEO PPP snapshot, written to KV
// independently. A failed refresh leaves that snapshot's last good copy in
// KV and doesn't stop the other; the run still fails (so Cloudflare's
// dashboard shows it) when either did.

import { refreshRatesSnapshot, type SnapshotEnv } from './exchange-rates/snapshot';
import { refreshImfSnapshot } from './imf/pppex';

export type DailySnapshotEnv = SnapshotEnv;

export async function runDailySnapshots(env: DailySnapshotEnv): Promise<void> {
  const results = await Promise.allSettled([refreshRatesSnapshot(env), refreshImfSnapshot(env)]);
  const failures = results.flatMap((r, i) => (r.status === 'rejected' ? [`${i === 0 ? 'exchange rates' : 'IMF WEO PPP'}: ${r.reason instanceof Error ? r.reason.message : 'failed'}`] : []));
  if (failures.length > 0) throw new Error(`Daily snapshot failed (${failures.join('; ')})`);
}
