// PPP (Purchasing Power Parity) data for regional pricing
// PPP multipliers synced from World Bank API on 2026-02-01
// Source: PA.NUS.PPP indicator (PPP conversion factor, GDP)
// Formula: pppMultiplier = PPP Conversion Factor / Market Exchange Rate
// SL, LR and SO (which held the old clamp limits 0.10 / 2.00) recomputed from World Bank 2024 data on 2026-12-12;
// VE removed (no figure). ZW recomputed from World Bank 2025 data (in ZiG) on 2026-12-12.
// The live figures' own currencies: WORLD_BANK_FIGURE_CURRENCY (src/lib/world-bank) and IMF_FIGURE_CURRENCY (src/lib/imf). Figures are used as they are: no clamp (see SUSPECT_MULTIPLIER_RANGE in strategies.ts).
// No minimum price (board decision on PRI-179): the stores' own minimums apply.

export interface PricingIndexEntry {
  regionCode: string;
  pppMultiplier: number;      // PPP price level relative to the US (used as it is, no clamp)
}

// PPP multipliers adjust prices based on purchasing power
// US = 1.0 (base reference)
// Lower values = lower prices for lower purchasing power regions
// Higher values = similar or premium pricing for high purchasing power regions
export const PRICING_INDEX: Record<string, PricingIndexEntry> = {
  // North America
  US: { regionCode: 'US', pppMultiplier: 1.0 },
  CA: { regionCode: 'CA', pppMultiplier: 0.85 },
  MX: { regionCode: 'MX', pppMultiplier: 0.57 },

  // Western Europe
  GB: { regionCode: 'GB', pppMultiplier: 0.91 },
  DE: { regionCode: 'DE', pppMultiplier: 0.83 },
  FR: { regionCode: 'FR', pppMultiplier: 0.81 },
  IT: { regionCode: 'IT', pppMultiplier: 0.71 },
  ES: { regionCode: 'ES', pppMultiplier: 0.67 },
  NL: { regionCode: 'NL', pppMultiplier: 0.87 },
  BE: { regionCode: 'BE', pppMultiplier: 0.84 },
  AT: { regionCode: 'AT', pppMultiplier: 0.84 },
  CH: { regionCode: 'CH', pppMultiplier: 1.23 },
  IE: { regionCode: 'IE', pppMultiplier: 0.88 },
  PT: { regionCode: 'PT', pppMultiplier: 0.61 },
  LU: { regionCode: 'LU', pppMultiplier: 0.97 },
  MC: { regionCode: 'MC', pppMultiplier: 0.81 },
  SM: { regionCode: 'SM', pppMultiplier: 0.84 },
  VA: { regionCode: 'VA', pppMultiplier: 0.81 },
  LI: { regionCode: 'LI', pppMultiplier: 1.23 },

  // Northern Europe
  SE: { regionCode: 'SE', pppMultiplier: 0.96 },
  NO: { regionCode: 'NO', pppMultiplier: 0.95 },
  DK: { regionCode: 'DK', pppMultiplier: 0.96 },
  FI: { regionCode: 'FI', pppMultiplier: 0.90 },
  IS: { regionCode: 'IS', pppMultiplier: 1.16 },

  // Eastern Europe
  PL: { regionCode: 'PL', pppMultiplier: 0.55 },
  CZ: { regionCode: 'CZ', pppMultiplier: 0.63 },
  HU: { regionCode: 'HU', pppMultiplier: 0.55 },
  RO: { regionCode: 'RO', pppMultiplier: 0.44 },
  BG: { regionCode: 'BG', pppMultiplier: 0.46 },
  SK: { regionCode: 'SK', pppMultiplier: 0.60 },
  SI: { regionCode: 'SI', pppMultiplier: 0.65 },
  HR: { regionCode: 'HR', pppMultiplier: 0.53 },
  RS: { regionCode: 'RS', pppMultiplier: 0.46 },
  BA: { regionCode: 'BA', pppMultiplier: 0.44 },
  MK: { regionCode: 'MK', pppMultiplier: 0.38 },
  AL: { regionCode: 'AL', pppMultiplier: 0.48 },
  MD: { regionCode: 'MD', pppMultiplier: 0.43 },

  // Baltic States
  EE: { regionCode: 'EE', pppMultiplier: 0.69 },
  LV: { regionCode: 'LV', pppMultiplier: 0.59 },
  LT: { regionCode: 'LT', pppMultiplier: 0.58 },

  // CIS & Eastern
  RU: { regionCode: 'RU', pppMultiplier: 0.38 },
  UA: { regionCode: 'UA', pppMultiplier: 0.27 },
  BY: { regionCode: 'BY', pppMultiplier: 0.29 },
  KZ: { regionCode: 'KZ', pppMultiplier: 0.32 },
  UZ: { regionCode: 'UZ', pppMultiplier: 0.28 },
  KG: { regionCode: 'KG', pppMultiplier: 0.30 },
  TJ: { regionCode: 'TJ', pppMultiplier: 0.29 },
  TM: { regionCode: 'TM', pppMultiplier: 0.43 },
  AM: { regionCode: 'AM', pppMultiplier: 0.39 },
  AZ: { regionCode: 'AZ', pppMultiplier: 0.29 },
  GE: { regionCode: 'GE', pppMultiplier: 0.33 },

  // Middle East
  IL: { regionCode: 'IL', pppMultiplier: 1.13 },
  AE: { regionCode: 'AE', pppMultiplier: 0.63 },
  SA: { regionCode: 'SA', pppMultiplier: 0.49 },
  QA: { regionCode: 'QA', pppMultiplier: 0.61 },
  KW: { regionCode: 'KW', pppMultiplier: 0.63 },
  BH: { regionCode: 'BH', pppMultiplier: 0.44 },
  OM: { regionCode: 'OM', pppMultiplier: 0.49 },
  JO: { regionCode: 'JO', pppMultiplier: 0.43 },
  LB: { regionCode: 'LB', pppMultiplier: 0.27 },
  IQ: { regionCode: 'IQ', pppMultiplier: 0.42 },
  YE: { regionCode: 'YE', pppMultiplier: 0.39 },

  // Asia Pacific - Developed
  JP: { regionCode: 'JP', pppMultiplier: 0.61 },
  KR: { regionCode: 'KR', pppMultiplier: 0.56 },
  AU: { regionCode: 'AU', pppMultiplier: 0.96 },
  NZ: { regionCode: 'NZ', pppMultiplier: 0.88 },
  SG: { regionCode: 'SG', pppMultiplier: 0.63 },
  HK: { regionCode: 'HK', pppMultiplier: 0.72 },
  TW: { regionCode: 'TW', pppMultiplier: 0.60 },
  MO: { regionCode: 'MO', pppMultiplier: 0.57 },

  // Asia Pacific - Emerging
  IN: { regionCode: 'IN', pppMultiplier: 0.22 },
  ID: { regionCode: 'ID', pppMultiplier: 0.28 },
  MY: { regionCode: 'MY', pppMultiplier: 0.36 },
  TH: { regionCode: 'TH', pppMultiplier: 0.33 },
  VN: { regionCode: 'VN', pppMultiplier: 0.27 },
  PH: { regionCode: 'PH', pppMultiplier: 0.33 },
  PK: { regionCode: 'PK', pppMultiplier: 0.24 },
  BD: { regionCode: 'BD', pppMultiplier: 0.24 },
  LK: { regionCode: 'LK', pppMultiplier: 0.28 },
  NP: { regionCode: 'NP', pppMultiplier: 0.23 },
  MM: { regionCode: 'MM', pppMultiplier: 0.23 },
  KH: { regionCode: 'KH', pppMultiplier: 0.33 },
  LA: { regionCode: 'LA', pppMultiplier: 0.20 },
  MN: { regionCode: 'MN', pppMultiplier: 0.34 },
  MV: { regionCode: 'MV', pppMultiplier: 0.51 },

  // Latin America
  BR: { regionCode: 'BR', pppMultiplier: 0.48 },
  AR: { regionCode: 'AR', pppMultiplier: 0.29 }, // Uses USD
  CL: { regionCode: 'CL', pppMultiplier: 0.51 },
  CO: { regionCode: 'CO', pppMultiplier: 0.39 },
  PE: { regionCode: 'PE', pppMultiplier: 0.53 },
  EC: { regionCode: 'EC', pppMultiplier: 0.43 },
  // VE: no entry. The World Bank has no PPP factor for Venezuela after 2011 (checked 2026-12-12);
  // calculateRegionalPrice uses the default multiplier and warns.
  BO: { regionCode: 'BO', pppMultiplier: 0.34 },
  PY: { regionCode: 'PY', pppMultiplier: 0.39 },
  UY: { regionCode: 'UY', pppMultiplier: 0.70 },

  // Central America & Caribbean
  GT: { regionCode: 'GT', pppMultiplier: 0.43 },
  CR: { regionCode: 'CR', pppMultiplier: 0.62 },
  PA: { regionCode: 'PA', pppMultiplier: 0.46 },
  SV: { regionCode: 'SV', pppMultiplier: 0.42 },
  HN: { regionCode: 'HN', pppMultiplier: 0.43 },
  NI: { regionCode: 'NI', pppMultiplier: 0.33 },
  BZ: { regionCode: 'BZ', pppMultiplier: 0.54 },
  DO: { regionCode: 'DO', pppMultiplier: 0.37 },
  JM: { regionCode: 'JM', pppMultiplier: 0.60 },
  TT: { regionCode: 'TT', pppMultiplier: 0.52 },
  HT: { regionCode: 'HT', pppMultiplier: 0.68 },
  BS: { regionCode: 'BS', pppMultiplier: 0.96 },
  BB: { regionCode: 'BB', pppMultiplier: 1.07 },
  AG: { regionCode: 'AG', pppMultiplier: 0.71 },
  DM: { regionCode: 'DM', pppMultiplier: 0.49 },
  GD: { regionCode: 'GD', pppMultiplier: 0.58 },
  KN: { regionCode: 'KN', pppMultiplier: 0.69 },
  LC: { regionCode: 'LC', pppMultiplier: 0.51 },
  AW: { regionCode: 'AW', pppMultiplier: 0.78 },
  KY: { regionCode: 'KY', pppMultiplier: 1.12 },
  VG: { regionCode: 'VG', pppMultiplier: 1.02 },
  TC: { regionCode: 'TC', pppMultiplier: 0.99 },
  BM: { regionCode: 'BM', pppMultiplier: 1.15 },
  SR: { regionCode: 'SR', pppMultiplier: 0.28 },

  // Africa - North
  EG: { regionCode: 'EG', pppMultiplier: 0.13 },
  MA: { regionCode: 'MA', pppMultiplier: 0.44 },
  DZ: { regionCode: 'DZ', pppMultiplier: 0.34 },
  TN: { regionCode: 'TN', pppMultiplier: 0.32 },
  LY: { regionCode: 'LY', pppMultiplier: 0.35 },

  // Africa - Sub-Saharan
  ZA: { regionCode: 'ZA', pppMultiplier: 0.46 },
  NG: { regionCode: 'NG', pppMultiplier: 0.13 },
  KE: { regionCode: 'KE', pppMultiplier: 0.34 },
  GH: { regionCode: 'GH', pppMultiplier: 0.39 },
  TZ: { regionCode: 'TZ', pppMultiplier: 0.29 },
  UG: { regionCode: 'UG', pppMultiplier: 0.35 },
  RW: { regionCode: 'RW', pppMultiplier: 0.24 },
  ET: { regionCode: 'ET', pppMultiplier: 0.18 },
  SN: { regionCode: 'SN', pppMultiplier: 0.38 },
  CI: { regionCode: 'CI', pppMultiplier: 0.39 },
  CM: { regionCode: 'CM', pppMultiplier: 0.36 },
  AO: { regionCode: 'AO', pppMultiplier: 0.29 },
  MZ: { regionCode: 'MZ', pppMultiplier: 0.39 },
  ZM: { regionCode: 'ZM', pppMultiplier: 0.37 },
  ZW: { regionCode: 'ZW', pppMultiplier: 0.56 }, // 2025: PPP 14.85 / PA.NUS.FCRF 26.60 (ZiG)
  BW: { regionCode: 'BW', pppMultiplier: 0.37 },
  NA: { regionCode: 'NA', pppMultiplier: 0.43 },
  MU: { regionCode: 'MU', pppMultiplier: 0.39 },
  SC: { regionCode: 'SC', pppMultiplier: 0.53 },
  ML: { regionCode: 'ML', pppMultiplier: 0.36 },
  BF: { regionCode: 'BF', pppMultiplier: 0.37 },
  NE: { regionCode: 'NE', pppMultiplier: 0.39 },
  TD: { regionCode: 'TD', pppMultiplier: 0.39 },
  CF: { regionCode: 'CF', pppMultiplier: 0.45 },
  CD: { regionCode: 'CD', pppMultiplier: 0.45 },
  CG: { regionCode: 'CG', pppMultiplier: 0.39 },
  GA: { regionCode: 'GA', pppMultiplier: 0.42 },
  BJ: { regionCode: 'BJ', pppMultiplier: 0.37 },
  TG: { regionCode: 'TG', pppMultiplier: 0.37 },
  GN: { regionCode: 'GN', pppMultiplier: 0.36 },
  GW: { regionCode: 'GW', pppMultiplier: 0.36 },
  SL: { regionCode: 'SL', pppMultiplier: 0.23 }, // 2024: PPP 5.165 / PA.NUS.ATLS 22.587 (new leone)
  LR: { regionCode: 'LR', pppMultiplier: 0.45 }, // 2024: PPP 0.454, in US dollars (World Bank: national accounts in USD)
  GM: { regionCode: 'GM', pppMultiplier: 0.23 },
  CV: { regionCode: 'CV', pppMultiplier: 0.51 },
  ER: { regionCode: 'ER', pppMultiplier: 0.33 },
  DJ: { regionCode: 'DJ', pppMultiplier: 0.45 },
  SO: { regionCode: 'SO', pppMultiplier: 0.39 }, // 2024: PPP 11033.7 / PA.NUS.ATLS 28117.8 (official SOS rate is not the one in use)
  KM: { regionCode: 'KM', pppMultiplier: 0.46 },

  // Oceania & Pacific
  FJ: { regionCode: 'FJ', pppMultiplier: 0.43 },
  PG: { regionCode: 'PG', pppMultiplier: 0.56 },
  WS: { regionCode: 'WS', pppMultiplier: 0.63 },
  TO: { regionCode: 'TO', pppMultiplier: 0.72 },
  VU: { regionCode: 'VU', pppMultiplier: 0.95 },
  SB: { regionCode: 'SB', pppMultiplier: 0.73 },
  FM: { regionCode: 'FM', pppMultiplier: 0.96 },

  // Turkey
  TR: { regionCode: 'TR', pppMultiplier: 0.26 },

  // Mediterranean Islands
  CY: { regionCode: 'CY', pppMultiplier: 0.68 },
  MT: { regionCode: 'MT', pppMultiplier: 0.68 },
  GI: { regionCode: 'GI', pppMultiplier: 0.91 },
  GR: { regionCode: 'GR', pppMultiplier: 0.61 },
};

// Default entry for regions not in the index
export const DEFAULT_PRICING_INDEX_ENTRY: PricingIndexEntry = {
  regionCode: 'DEFAULT',
  pppMultiplier: 0.5,
};

export function getPricingIndexEntry(regionCode: string): PricingIndexEntry {
  return PRICING_INDEX[regionCode] || { ...DEFAULT_PRICING_INDEX_ENTRY, regionCode };
}

// Map of region codes to their actual local currencies (what World Bank PPP data is based on)
// This may differ from what Apple/Google uses for billing. Keep it current: SL is SLE (SLL withdrawn 2022, 1000:1), ZW is
// ZiG/ZWG (ZWL replaced 2024), BG is EUR (euro since 2026-01-01). Every currency here needs
// a FALLBACK_EXCHANGE_RATES entry.
export const LOCAL_CURRENCIES: Record<string, string> = {
  // Americas
  US: 'USD', CA: 'CAD', MX: 'MXN', BR: 'BRL', AR: 'ARS', CL: 'CLP', CO: 'COP', PE: 'PEN',
  VE: 'VES', EC: 'USD', UY: 'UYU', PY: 'PYG', BO: 'BOB', CR: 'CRC', PA: 'USD', GT: 'GTQ',
  HN: 'HNL', SV: 'USD', NI: 'NIO', DO: 'DOP', JM: 'JMD', TT: 'TTD', BS: 'BSD', BB: 'BBD',
  BZ: 'BZD', GY: 'GYD', SR: 'SRD', HT: 'HTG',
  // Caribbean (East Caribbean Dollar countries)
  AG: 'XCD', DM: 'XCD', GD: 'XCD', KN: 'XCD', LC: 'XCD', VC: 'XCD',
  // Caribbean/Atlantic (other)
  VG: 'USD', KY: 'KYD', TC: 'USD', AW: 'AWG', BM: 'BMD',
  // Europe
  GB: 'GBP', DE: 'EUR', FR: 'EUR', IT: 'EUR', ES: 'EUR', NL: 'EUR', BE: 'EUR', AT: 'EUR',
  CH: 'CHF', SE: 'SEK', NO: 'NOK', DK: 'DKK', FI: 'EUR', PL: 'PLN', CZ: 'CZK', HU: 'HUF',
  RO: 'RON', BG: 'EUR', HR: 'EUR', SK: 'EUR', SI: 'EUR', LT: 'EUR', LV: 'EUR', EE: 'EUR',
  IE: 'EUR', PT: 'EUR', GR: 'EUR', LU: 'EUR', MT: 'EUR', CY: 'EUR', IS: 'ISK',
  RS: 'RSD', BA: 'BAM', MK: 'MKD', AL: 'ALL', ME: 'EUR', XK: 'EUR', MD: 'MDL',
  UA: 'UAH', BY: 'BYN', RU: 'RUB',
  // European microstates
  MC: 'EUR', LI: 'CHF', SM: 'EUR', VA: 'EUR', GI: 'GIP',
  // Middle East
  IL: 'ILS', AE: 'AED', SA: 'SAR', QA: 'QAR', KW: 'KWD', BH: 'BHD', OM: 'OMR',
  JO: 'JOD', LB: 'LBP', IQ: 'IQD', YE: 'YER', TR: 'TRY',
  // Asia
  JP: 'JPY', KR: 'KRW', CN: 'CNY', HK: 'HKD', TW: 'TWD', SG: 'SGD', MY: 'MYR',
  TH: 'THB', ID: 'IDR', PH: 'PHP', VN: 'VND', IN: 'INR', PK: 'PKR', BD: 'BDT',
  LK: 'LKR', NP: 'NPR', MM: 'MMK', KH: 'KHR', LA: 'LAK', MN: 'MNT', KZ: 'KZT',
  UZ: 'UZS', TM: 'TMT', KG: 'KGS', TJ: 'TJS', AZ: 'AZN', GE: 'GEL', AM: 'AMD',
  MO: 'MOP', BN: 'BND', BT: 'BTN', MV: 'MVR', AF: 'AFN',
  // Oceania
  AU: 'AUD', NZ: 'NZD', FJ: 'FJD', PG: 'PGK', SB: 'SBD', VU: 'VUV', WS: 'WST',
  TO: 'TOP', PW: 'USD', FM: 'USD', NR: 'AUD',
  // Africa
  ZA: 'ZAR', EG: 'EGP', NG: 'NGN', KE: 'KES', GH: 'GHS', TZ: 'TZS', UG: 'UGX',
  ET: 'ETB', MA: 'MAD', DZ: 'DZD', TN: 'TND', LY: 'LYD', SD: 'SDG', AO: 'AOA',
  MZ: 'MZN', ZM: 'ZMW', ZW: 'ZWG', BW: 'BWP', NA: 'NAD', SZ: 'SZL', LS: 'LSL',
  MW: 'MWK', RW: 'RWF', BI: 'BIF', MG: 'MGA', MU: 'MUR', SC: 'SCR', CM: 'XAF',
  CI: 'XOF', SN: 'XOF', GN: 'GNF', ML: 'XOF', BF: 'XOF', NE: 'XOF', TG: 'XOF',
  BJ: 'XOF', GA: 'XAF', CG: 'XAF', CD: 'CDF', TD: 'XAF', CF: 'XAF', GQ: 'XAF',
  GM: 'GMD', GW: 'XOF', LR: 'LRD', SL: 'SLE', CV: 'CVE', ST: 'STN', MR: 'MRU',
  DJ: 'DJF', ER: 'ERN', SO: 'SOS', SS: 'SSP', KM: 'KMF',
};
