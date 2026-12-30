// How the bulk pricing modals and the index checker name a region's live PPP
// source and year (/api/ppp: IMF WEO, else World Bank, else the static index;
// household consumption PPP for ppp-household: World Bank, else its static index).

import type { DynamicPPPData } from '@/lib/pricing';

export interface PppSourceInfo {
  source: 'imf-weo' | 'world-bank';
  edition?: string;
  baseYear?: number;
  regions: number;
}

/** /api/ppp metadata.householdPpp: where the ppp-household strategy's figures came from */
export interface HouseholdPppInfo {
  baseYear?: number;
  worldBankRegions: number;
  staticRegions: number;
  error?: string;
}

/**
 * "IMF WEO PPP data (2026)" for a region's multiplier tooltip; null for other
 * sources. For ppp-household: "World Bank household PPP data (2025)" from the
 * region's household figure.
 */
export function pppSourceLabel(source: string | undefined, entry: DynamicPPPData[string] | undefined, strategy?: string): string | null {
  if (strategy === 'ppp-household') {
    if (source !== 'world-bank') return null;
    const household = entry?.household;
    const name = 'World Bank household PPP data';
    return household?.pppYear !== undefined ? `${name} (${household.pppYear}${household.pppStale ? ', stale' : ''})` : name;
  }
  const name = source === 'imf-weo' ? 'IMF WEO PPP data' : source === 'world-bank' ? 'World Bank PPP data' : null;
  if (!name) return null;
  return entry?.pppYear !== undefined ? `${name} (${entry.pppYear}${entry.pppStale ? ', stale' : ''})` : name;
}

/** "World Bank (2025) • 150 regions; built-in index • 10 regions", or null without the metadata */
export function householdPppSummary(info: HouseholdPppInfo | undefined): string | null {
  if (!info) return null;
  const parts = [
    ...(info.worldBankRegions > 0 ? [`World Bank${info.baseYear !== undefined ? ` (${info.baseYear})` : ''} • ${info.worldBankRegions} regions`] : []),
    ...(info.staticRegions > 0 ? [`built-in index • ${info.staticRegions} regions`] : []),
  ];
  return parts.length > 0 ? parts.join('; ') : null;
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
