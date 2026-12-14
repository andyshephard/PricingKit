// How the bulk pricing modals and the index checker name a region's live PPP
// source and year (/api/ppp: IMF WEO, else World Bank, else the static index).

import type { DynamicPPPData } from '@/lib/pricing';

export interface PppSourceInfo {
  source: 'imf-weo' | 'world-bank';
  edition?: string;
  baseYear?: number;
  regions: number;
}

/** "IMF WEO PPP data (2026)" for a region's multiplier tooltip; null for other sources */
export function pppSourceLabel(source: string | undefined, entry: DynamicPPPData[string] | undefined): string | null {
  const name = source === 'imf-weo' ? 'IMF WEO PPP data' : source === 'world-bank' ? 'World Bank PPP data' : null;
  if (!name) return null;
  return entry?.pppYear !== undefined ? `${name} (${entry.pppYear}${entry.pppStale ? ', stale' : ''})` : name;
}

/** "IMF World Economic Outlook (October 2026) • 180 regions; World Bank (2024) • 5 regions", or null without live data */
export function pppSourceSummary(sources: PppSourceInfo[] | undefined): string | null {
  const parts = (sources ?? [])
    .filter((s) => s.regions > 0)
    .map((s) =>
      s.source === 'imf-weo'
        ? `IMF ${s.edition ?? 'World Economic Outlook'} • ${s.regions} regions`
        : `World Bank${s.baseYear !== undefined ? ` (${s.baseYear})` : ''} • ${s.regions} regions`
    );
  return parts.length > 0 ? parts.join('; ') : null;
}
