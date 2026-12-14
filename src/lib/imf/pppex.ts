// IMF World Economic Outlook: implied PPP conversion rate (PPPEX), the
// primary live PPP source (World Bank PA.NUS.PPP is the fallback, then the
// static PRICING_INDEX; see /api/ppp).
//
// Source: IMF DataMapper API, https://www.imf.org/external/datamapper/api/help
// (checked 2026-12-12: "The current version of the API is v2"; data at
// /api/v2/<indicator>[/<country>...][?periods=<years>]). The response used
// here, as returned on 2026-12-12 for /api/v2/PPPEX:
//   { "indicators": { "PPPEX": { "label": "Implied PPP conversion rate",
//       "unit": "National currency per international dollar",
//       "source": "World Economic Outlook (October 2026)", "dataset": "WEO",
//       "projection-year": 2026, "last-modified": "2026-10-08 14:43:36", ... } },
//     "values": { "PPPEX": { "<ISO alpha-3>": { "<year>": <number>, ... }, ... } },
//     "api": { "version": "2", "output-method": "json" } }
// 197 economies, 1980 to 2031 (WEO projections included). Early years of
// some series are 0 (no data); 0 and anything not a positive finite number is
// read as missing. Country and period filters were not applied by the API
// (it returned every country and year), so the whole indicator is fetched.
// The IMF publishes the WEO each April and October.
//
// This module has no Next or KV imports: the Worker cron
// (cloudflare-worker.ts) and the request path (client.ts) share it.

import { WORLD_BANK_TO_REGION } from '../world-bank/regions';
import type { RatesKv } from '../exchange-rates/snapshot';

export const IMF_PPPEX_URL = 'https://www.imf.org/external/datamapper/api/v2/PPPEX';
export const IMF_API_DOCS_URL = 'https://www.imf.org/external/datamapper/api/help';
/** Upstream request timeout */
export const IMF_FETCH_TIMEOUT_MS = 10_000;

/** World Bank map entries that are neither App Store nor Google Play territories */
const NOT_OUR_TERRITORIES = new Set(['ETH']);

/**
 * IMF codes -> our region codes. IMF uses ISO 3166-1 alpha-3, except UVK
 * (Kosovo) and WBG (West Bank and Gaza). Built on the World Bank map, plus the
 * IMF economies that are App Store or Google Play territories and missing
 * there. IMF economies that are not our territories (AND, BDI, ETH, GNQ, IRN,
 * KIR, LSO, MHL, PRI, SDN, SSD, SYR, TLS, TUV, WBG) are left out; the test
 * lists them and our territories the IMF doesn't cover.
 */
export const IMF_TO_REGION: Readonly<Record<string, string>> = {
  ...Object.fromEntries(Object.entries(WORLD_BANK_TO_REGION).filter(([code]) => !NOT_OUR_TERRITORIES.has(code))),
  ABW: 'AW',
  AFG: 'AF',
  BRB: 'BB',
  BRN: 'BN',
  BTN: 'BT',
  CHN: 'CN',
  GUY: 'GY',
  LIE: 'LI',
  MDG: 'MG',
  MNE: 'ME',
  MRT: 'MR',
  MWI: 'MW',
  NRU: 'NR',
  PLW: 'PW',
  SMR: 'SM',
  STP: 'ST',
  SWZ: 'SZ',
  UVK: 'XK',
  VCT: 'VC',
};

/**
 * IMF economies whose PPPEX is not in the currency LOCAL_CURRENCIES gives the
 * region (src/lib/pricing/indexes/ppp.ts), so /api/ppp divides by this
 * currency's rate instead. Somalia and Liberia report national accounts in US
 * dollars: their PPPEX is about 0.43 and 0.46 per international dollar
 * (October 2026), against World Bank PA.NUS.PRVT.PP 10,392 SOS (2021) for
 * Somalia (checked 2026-12-12). Bulgaria adopted the euro on 2026-01-01 and
 * the IMF reports its whole series in euros (0.444 in 2026; about 0.87 in
 * BGN). Zimbabwe's figures from 2024 are in ZiG (6.6 in 2024, 11.5 in 2026,
 * against 0.019 in 2021). Sierra Leone's are in old leones (5,616 in 2026,
 * World Bank 6.93 new leones): see IMF_OLD_UNITS_PER_FIGURE_CURRENCY.
 * LOCAL_CURRENCIES now also says EUR, ZWG and SLE for these three (PRI-175);
 * the entries stay so each source's currency is pinned where it is read.
 * Checked by comparing every mapped figure over its market rate with the
 * static index (2026-12-12); a new edition or a currency change can add entries.
 */
export const IMF_FIGURE_CURRENCY: Readonly<Record<string, string>> = {
  SOM: 'USD',
  LBR: 'USD',
  BGR: 'EUR',
  ZWE: 'ZWG',
  SLE: 'SLE',
};

/**
 * IMF economies whose PPPEX is in a redenominated currency's old unit: the
 * figure is divided by this many old units per unit of its IMF_FIGURE_CURRENCY.
 * Sierra Leone: 1,000 old leones (SLL) per new leone (SLE), fixed by law in
 * 2022; exchange-rate feeds still list SLL, but not at the current rate.
 */
export const IMF_OLD_UNITS_PER_FIGURE_CURRENCY: Readonly<Record<string, number>> = {
  SLE: 1000,
};

export interface ImfPppFigure {
  /** National currency per international dollar (or per `currency`) */
  factor: number;
  /** Set when the figure is in another currency than the region's local one (IMF_FIGURE_CURRENCY) */
  currency?: string;
  /** The WEO year of the figure: this year's estimate, else the latest year before it */
  year: number;
}

/** One WEO edition's PPPEX figures, as stored in the KV snapshot (JSON) */
export interface ImfPppSnapshot {
  source: 'imf-weo';
  /** Region code -> figure */
  figures: Record<string, ImfPppFigure>;
  /** The edition, from the indicator metadata, e.g. "World Economic Outlook (October 2026)" */
  edition?: string;
  /** The indicator's last-modified date (YYYY-MM-DD), when the IMF gave one */
  lastModified?: string;
  /** When PricingKit fetched it (ISO) */
  fetchedAt: string;
}

const positive = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v > 0;

/**
 * Read a DataMapper PPPEX response. Each mapped country gets the current
 * year's value (UTC year of `now`) or, without one, its latest value before
 * it; later years (projections) are never used. Throws when the shape isn't
 * the documented one or the US figure is missing.
 */
export function parseImfPppex(body: unknown, now: Date = new Date()): ImfPppSnapshot {
  const root = body as { values?: { PPPEX?: unknown }; indicators?: { PPPEX?: Record<string, unknown> } } | null;
  const series = root?.values?.PPPEX;
  if (typeof series !== 'object' || series === null || Array.isArray(series)) {
    throw new Error('IMF PPPEX: unexpected response');
  }
  const currentYear = now.getUTCFullYear();
  const figures: Record<string, ImfPppFigure> = {};
  for (const [code, values] of Object.entries(series as Record<string, unknown>)) {
    const region = Object.hasOwn(IMF_TO_REGION, code) ? IMF_TO_REGION[code] : undefined;
    if (!region || typeof values !== 'object' || values === null || Array.isArray(values)) continue;
    let best: ImfPppFigure | undefined;
    for (const [yearText, value] of Object.entries(values as Record<string, unknown>)) {
      if (!/^\d{4}$/.test(yearText) || !positive(value)) continue;
      const year = Number(yearText);
      if (year > currentYear) continue;
      if (!best || year > best.year) best = { factor: value, year };
    }
    if (!best) continue;
    if (Object.hasOwn(IMF_OLD_UNITS_PER_FIGURE_CURRENCY, code)) best = { ...best, factor: best.factor / IMF_OLD_UNITS_PER_FIGURE_CURRENCY[code] };
    figures[region] = Object.hasOwn(IMF_FIGURE_CURRENCY, code) ? { ...best, currency: IMF_FIGURE_CURRENCY[code] } : best;
  }
  if (!figures.US) throw new Error('IMF PPPEX: no US figure');
  const meta = root?.indicators?.PPPEX;
  const edition = typeof meta?.source === 'string' ? meta.source.slice(0, 100) : undefined;
  const modified = typeof meta?.['last-modified'] === 'string' ? meta['last-modified'].slice(0, 10) : undefined;
  return {
    source: 'imf-weo',
    figures,
    ...(edition ? { edition } : {}),
    ...(modified && /^\d{4}-\d{2}-\d{2}$/.test(modified) ? { lastModified: modified } : {}),
    fetchedAt: now.toISOString(),
  };
}

/** One request to the IMF DataMapper; an error body is never passed on */
export async function fetchImfPppex(now: Date = new Date()): Promise<ImfPppSnapshot> {
  const response = await fetch(IMF_PPPEX_URL, {
    headers: { Accept: 'application/json' },
    signal: AbortSignal.timeout(IMF_FETCH_TIMEOUT_MS),
  });
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    throw new Error(`IMF DataMapper API error: ${response.status}`);
  }
  return parseImfPppex(await response.json(), now);
}

export function isImfSnapshot(value: unknown): value is ImfPppSnapshot {
  if (typeof value !== 'object' || value === null) return false;
  const v = value as Record<string, unknown>;
  if (v.source !== 'imf-weo' || typeof v.fetchedAt !== 'string' || !Number.isFinite(Date.parse(v.fetchedAt))) return false;
  if (typeof v.figures !== 'object' || v.figures === null || Array.isArray(v.figures)) return false;
  return Object.values(v.figures).every(
    (f) =>
      typeof f === 'object' &&
      f !== null &&
      positive((f as ImfPppFigure).factor) &&
      Number.isInteger((f as ImfPppFigure).year) &&
      ((f as ImfPppFigure).currency === undefined || /^[A-Z]{3}$/.test(String((f as ImfPppFigure).currency)))
  );
}

// ---------------------------------------------------------------------------
// The daily KV snapshot (Workers). It shares the EXCHANGE_RATES namespace
// with the exchange-rate snapshot (public reference data only, never user
// data) under its own key.

export const IMF_SNAPSHOT_KV_KEY = 'imf-weo/pppex/v1';

export interface ImfSnapshotEnv {
  EXCHANGE_RATES?: RatesKv;
}

/** The IMF snapshot in KV, or null when there is none or it doesn't parse */
export async function readImfSnapshot(kv: RatesKv): Promise<ImfPppSnapshot | null> {
  try {
    const text = await kv.get(IMF_SNAPSHOT_KV_KEY, 'text');
    if (!text) return null;
    const data: unknown = JSON.parse(text);
    return isImfSnapshot(data) ? data : null;
  } catch {
    return null;
  }
}

/**
 * The Cron Trigger's job: fetch PPPEX and write it to KV. Throws when the
 * binding is missing or the fetch or parse fails; the last good snapshot is
 * then left as it was.
 */
export async function refreshImfSnapshot(env: ImfSnapshotEnv, now: Date = new Date()): Promise<ImfPppSnapshot> {
  const kv = env.EXCHANGE_RATES;
  if (!kv) throw new Error('No EXCHANGE_RATES KV binding: add it to wrangler.jsonc (kv_namespaces).');
  const data = await fetchImfPppex(now);
  await kv.put(IMF_SNAPSHOT_KV_KEY, JSON.stringify(data));
  return data;
}
