// IMF WEO PPPEX: parsing the DataMapper response, the region mapping, the
// fetch and the daily KV snapshot. fetch is stubbed (never the live API) and
// KV is an in-memory fake.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { APPLE_TERRITORIES } from '@/lib/apple-connect/territories';
import { GOOGLE_PLAY_REGIONS } from '@/lib/google-play/types';
import {
  IMF_PPPEX_URL,
  IMF_SNAPSHOT_KV_KEY,
  IMF_TO_REGION,
  parseImfPppex,
  readImfSnapshot,
  refreshImfSnapshot,
} from '../pppex';
import { runDailySnapshots } from '../../daily-snapshots';
import type { RatesKv } from '@/lib/exchange-rates/snapshot';

const NOW = new Date('2026-12-12T00:00:00Z');

/** A response shaped like /api/v2/PPPEX on 2026-12-12 (values made up, years and zeros as the IMF returns them) */
function imfBody(values: Record<string, Record<string, number | null>> = {}) {
  return {
    indicators: {
      PPPEX: {
        label: 'Implied PPP conversion rate',
        description: 'Purchasing Power Parity (PPP) is a theory ...',
        source: 'World Economic Outlook (October 2026)',
        unit: 'National currency per international dollar',
        dataset: 'WEO',
        'projection-year': 2026,
        'last-modified': '2026-10-08 14:43:36',
      },
    },
    values: {
      PPPEX: {
        USA: { '2024': 1, '2025': 1, '2026': 1, '2027': 1 },
        TUR: { '1980': 0, '2024': 12.5, '2025': 16.7, '2026': 21.1, '2027': 26 },
        IND: { '2024': 19.5, '2025': 19.9 },
        ...values,
      },
    },
    api: { version: '2', 'output-method': 'json' },
  };
}

function fakeKv(initial: Record<string, string> = {}): RatesKv & { data: Map<string, string>; put: ReturnType<typeof vi.fn> } {
  const data = new Map(Object.entries(initial));
  return {
    data,
    get: vi.fn(async (key: string) => data.get(key) ?? null),
    put: vi.fn(async (key: string, value: string) => {
      data.set(key, value);
    }),
  };
}

describe('parseImfPppex', () => {
  it("uses this year's value, else the latest before it; never a projection after this year", () => {
    const parsed = parseImfPppex(imfBody(), NOW);
    expect(parsed.figures.US).toEqual({ factor: 1, year: 2026 });
    expect(parsed.figures.TR).toEqual({ factor: 21.1, year: 2026 });
    expect(parsed.figures.IN).toEqual({ factor: 19.9, year: 2025 });
    expect(parsed).toMatchObject({ source: 'imf-weo', edition: 'World Economic Outlook (October 2026)', lastModified: '2026-10-08', fetchedAt: NOW.toISOString() });
  });

  it('reads 0, null and non-numbers as missing; a country with nothing usable is absent', () => {
    const parsed = parseImfPppex(imfBody({ ARG: { '2025': 568.6, '2026': 0 }, SYR: { '2010': 40 }, ERI: { '2019': null, '2020': 0 }, BRA: { '2026': Number.NaN } }), NOW);
    expect(parsed.figures.AR).toEqual({ factor: 568.6, year: 2025 });
    expect(parsed.figures.ER).toBeUndefined();
    expect(parsed.figures.BR).toBeUndefined();
    // SYR is not one of our territories
    expect(Object.keys(parsed.figures)).not.toContain('SY');
  });

  it('maps IMF-only codes: UVK is Kosovo (XK), LIE, SMR, ABW and CHN', () => {
    const parsed = parseImfPppex(imfBody({ UVK: { '2026': 0.354 }, LIE: { '2026': 1.2 }, SMR: { '2026': 0.6 }, ABW: { '2026': 1.4 }, CHN: { '2026': 3.4 } }), NOW);
    expect(parsed.figures).toMatchObject({ XK: { factor: 0.354 }, LI: { factor: 1.2 }, SM: { factor: 0.6 }, AW: { factor: 1.4 }, CN: { factor: 3.4 } });
  });

  it("marks Somalia and Liberia as US dollar figures (their national accounts are in USD); Sierra Leone's old leones become new leones (SLE)", () => {
    const parsed = parseImfPppex(imfBody({ SOM: { '2026': 0.43 }, LBR: { '2026': 0.462 }, SLE: { '2026': 5615.959 } }), NOW);
    expect(parsed.figures.SO).toEqual({ factor: 0.43, year: 2026, currency: 'USD' });
    expect(parsed.figures.LR).toEqual({ factor: 0.462, year: 2026, currency: 'USD' });
    expect(parsed.figures.SL).toEqual({ factor: 5.615959, year: 2026, currency: 'SLE' });
  });

  it('refuses an unexpected shape or a response without the US', () => {
    expect(() => parseImfPppex({ values: {} }, NOW)).toThrow(/unexpected response/);
    expect(() => parseImfPppex([], NOW)).toThrow(/unexpected response/);
    expect(() => parseImfPppex({ values: { PPPEX: { DEU: { '2026': 0.7 } } } }, NOW)).toThrow(/no US figure/);
  });
});

describe('IMF code mapping', () => {
  // Every economy in /api/v2/PPPEX on 2026-12-12 (World Economic Outlook, October 2026)
  const IMF_ECONOMIES_OCT_2026 = `ABW AFG AGO ALB AND ARE ARG ARM ATG AUS AUT AZE BDI BEL BEN BFA BGD BGR BHR BHS BIH BLR BLZ BOL BRA
    BRB BRN BTN BWA CAF CAN CHE CHL CHN CIV CMR COD COG COL COM CPV CRI CYP CZE DEU DJI DMA DNK DOM DZA
    ECU EGY ERI ESP EST ETH FIN FJI FRA FSM GAB GBR GEO GHA GIN GMB GNB GNQ GRC GRD GTM GUY HKG HND HRV
    HTI HUN IDN IND IRL IRN IRQ ISL ISR ITA JAM JOR JPN KAZ KEN KGZ KHM KIR KNA KOR KWT LAO LBN LBR LBY
    LCA LIE LKA LSO LTU LUX LVA MAC MAR MDA MDG MDV MEX MHL MKD MLI MLT MMR MNE MNG MOZ MRT MUS MWI MYS
    NAM NER NGA NIC NLD NOR NPL NRU NZL OMN PAK PAN PER PHL PLW PNG POL PRI PRT PRY QAT ROU RUS RWA SAU
    SDN SEN SGP SLB SLE SLV SMR SOM SRB SSD STP SUR SVK SVN SWE SWZ SYC SYR TCD TGO THA TJK TKM TLS TON
    TTO TUN TUR TUV TWN TZA UGA UKR URY USA UVK UZB VCT VEN VNM VUT WBG WSM YEM ZAF ZMB ZWE`.split(/\s+/);
  const ourTerritories = new Set([...APPLE_TERRITORIES.map((t) => t.alpha2), ...GOOGLE_PLAY_REGIONS.map((r) => r.code)]);

  it('maps every code to one of our territories, and IMF and Apple agree on alpha-3 codes', () => {
    for (const [code, region] of Object.entries(IMF_TO_REGION)) {
      expect(ourTerritories.has(region), `${code} -> ${region}`).toBe(true);
      const apple = APPLE_TERRITORIES.find((t) => t.alpha2 === region);
      if (apple && code !== 'UVK') expect(apple.alpha3, region).toBe(code);
    }
  });

  it('lists the IMF economies that are not our territories (left unmapped)', () => {
    expect(IMF_ECONOMIES_OCT_2026).toHaveLength(197);
    expect(IMF_ECONOMIES_OCT_2026.filter((code) => !Object.hasOwn(IMF_TO_REGION, code))).toEqual([
      'AND', 'BDI', 'ETH', 'GNQ', 'IRN', 'KIR', 'LSO', 'MHL', 'PRI', 'SDN', 'SSD', 'SYR', 'TLS', 'TUV', 'WBG',
    ]);
  });

  it('lists our territories the IMF has no figure for (World Bank or the static index there)', () => {
    const covered = new Set(IMF_ECONOMIES_OCT_2026.map((code) => IMF_TO_REGION[code]).filter(Boolean));
    expect([...ourTerritories].filter((r) => !covered.has(r)).sort()).toEqual(['AI', 'BM', 'GI', 'KY', 'MC', 'MS', 'TC', 'VA', 'VG']);
  });
});

describe('the daily IMF snapshot', () => {
  let fetchMock: ReturnType<typeof vi.fn>;
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
    fetchMock = vi.fn(async () => new Response(JSON.stringify(imfBody())));
    vi.stubGlobal('fetch', fetchMock);
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('fetches the whole indicator once, with a timeout, and writes the snapshot to KV', async () => {
    const kv = fakeKv();
    await refreshImfSnapshot({ EXCHANGE_RATES: kv }, NOW);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][0]).toBe(IMF_PPPEX_URL);
    expect((fetchMock.mock.calls[0][1] as RequestInit).signal).toBeInstanceOf(AbortSignal);
    const stored = await readImfSnapshot(kv);
    expect(stored?.figures.TR).toEqual({ factor: 21.1, year: 2026 });
    expect(kv.put).toHaveBeenCalledWith(IMF_SNAPSHOT_KV_KEY, expect.any(String));
  });

  it('a failed fetch or an unreadable response keeps the last good snapshot', async () => {
    const kv = fakeKv();
    await refreshImfSnapshot({ EXCHANGE_RATES: kv }, NOW);
    const before = kv.data.get(IMF_SNAPSHOT_KV_KEY);

    fetchMock.mockResolvedValueOnce(new Response('upstream said <secret details>', { status: 503 }));
    await expect(refreshImfSnapshot({ EXCHANGE_RATES: kv }, NOW)).rejects.toThrow(/^IMF DataMapper API error: 503$/);
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ values: { PPPEX: {} } })));
    await expect(refreshImfSnapshot({ EXCHANGE_RATES: kv }, NOW)).rejects.toThrow(/no US figure/);
    fetchMock.mockRejectedValueOnce(new TypeError('network down'));
    await expect(refreshImfSnapshot({ EXCHANGE_RATES: kv }, NOW)).rejects.toThrow(/network down/);

    expect(kv.put).toHaveBeenCalledTimes(1);
    expect(kv.data.get(IMF_SNAPSHOT_KV_KEY)).toBe(before);
  });

  it('reads a missing or corrupt snapshot as none', async () => {
    expect(await readImfSnapshot(fakeKv())).toBeNull();
    expect(await readImfSnapshot(fakeKv({ [IMF_SNAPSHOT_KV_KEY]: '{not json' }))).toBeNull();
    expect(await readImfSnapshot(fakeKv({ [IMF_SNAPSHOT_KV_KEY]: JSON.stringify({ source: 'imf-weo', fetchedAt: NOW.toISOString(), figures: { US: { factor: -1, year: 2026 } } }) }))).toBeNull();
  });

  it('the cron writes both snapshots independently: an IMF failure leaves the exchange rates written, and fails the run', async () => {
    const kv = fakeKv();
    fetchMock.mockImplementation(async (url: string) =>
      String(url).startsWith('https://openexchangerates.org/')
        ? new Response(JSON.stringify({ base: 'USD', rates: { USD: 1 }, timestamp: 1_900_000_000 }))
        : new Response('down', { status: 500 })
    );
    await expect(runDailySnapshots({ EXCHANGE_RATES: kv, OPEN_EXCHANGE_RATES_APP_ID: 'operatorkey0000' })).rejects.toThrow(/IMF WEO PPP: IMF DataMapper API error: 500/);
    expect([...kv.data.keys()]).toEqual(['exchange-rates/latest/v1']);
  });

  it('the cron writes the IMF snapshot even without an exchange-rates key', async () => {
    const kv = fakeKv();
    await expect(runDailySnapshots({ EXCHANGE_RATES: kv })).rejects.toThrow(/exchange rates: No OPEN_EXCHANGE_RATES_APP_ID/);
    expect([...kv.data.keys()]).toEqual([IMF_SNAPSHOT_KV_KEY]);
  });
});
