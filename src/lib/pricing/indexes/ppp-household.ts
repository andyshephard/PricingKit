// Household final consumption PPP: a price level per region relative to the US,
// for the ppp-household strategy (strategies.ts). The ppp strategy uses GDP PPP
// (all goods and services an economy produces); this one uses the PPP of what
// households buy, which follows consumer prices more closely.
//
// Synced from the World Bank API on 2026-12-30 (last updated 2026-12-16):
//   pppMultiplier = PA.NUS.PRVT.PP (PPP conversion factor, private consumption, LCU per international $)
//                 / PA.NUS.ATLS (DEC alternative conversion factor, LCU per US$), same country and year
// ATLS is in the same currency units as the national accounts the PPP figure comes
// from (Liberia and Somalia in US dollars, Sierra Leone in new leones, Bulgaria in
// euros, Zimbabwe's 2021 figure in its 2021 units), so every ratio is a plain price
// level and no country is left out for its currency. `year` is each figure's data
// year (the most recent the World Bank has; most are 2025, a few older).
// The IMF publishes no household consumption PPP, so the World Bank is the only
// source (live: getHouseholdPPPMultipliers in src/lib/world-bank/ppp.ts).
// Figures are used as they are: no clamp (see SUSPECT_MULTIPLIER_RANGE in strategies.ts).
// Regions the World Bank has no figure for are absent: they get
// DEFAULT_HOUSEHOLD_PPP_ENTRY, with a warning on the price.

export interface HouseholdPppEntry {
  regionCode: string;
  /** Household consumption PPP price level relative to the US (used as it is, no clamp) */
  pppMultiplier: number;
  /** Data year of the World Bank figure */
  year: number;
}

/** The date of the snapshot below (REFERENCE_DATA.pppHousehold) */
export const HOUSEHOLD_PPP_SYNCED = '2026-12-30';
/** The data year most entries have (REFERENCE_DATA.pppHousehold.dataYear) */
export const HOUSEHOLD_PPP_DATA_YEAR = 2025;

export const HOUSEHOLD_PPP_INDEX: Record<string, HouseholdPppEntry> = {
  AE: { regionCode: 'AE', pppMultiplier: 0.69, year: 2025 },
  AG: { regionCode: 'AG', pppMultiplier: 0.81, year: 2025 },
  AL: { regionCode: 'AL', pppMultiplier: 0.54, year: 2025 },
  AM: { regionCode: 'AM', pppMultiplier: 0.41, year: 2025 },
  AO: { regionCode: 'AO', pppMultiplier: 0.34, year: 2025 },
  AR: { regionCode: 'AR', pppMultiplier: 0.45, year: 2021 },
  AT: { regionCode: 'AT', pppMultiplier: 0.85, year: 2025 },
  AU: { regionCode: 'AU', pppMultiplier: 0.95, year: 2025 },
  AZ: { regionCode: 'AZ', pppMultiplier: 0.32, year: 2025 },
  BA: { regionCode: 'BA', pppMultiplier: 0.44, year: 2025 },
  BD: { regionCode: 'BD', pppMultiplier: 0.29, year: 2025 },
  BE: { regionCode: 'BE', pppMultiplier: 0.87, year: 2025 },
  BF: { regionCode: 'BF', pppMultiplier: 0.33, year: 2025 },
  BG: { regionCode: 'BG', pppMultiplier: 0.47, year: 2025 },
  BH: { regionCode: 'BH', pppMultiplier: 0.49, year: 2025 },
  BJ: { regionCode: 'BJ', pppMultiplier: 0.34, year: 2025 },
  BO: { regionCode: 'BO', pppMultiplier: 0.39, year: 2025 },
  BR: { regionCode: 'BR', pppMultiplier: 0.46, year: 2025 },
  BS: { regionCode: 'BS', pppMultiplier: 1.09, year: 2025 },
  BW: { regionCode: 'BW', pppMultiplier: 0.39, year: 2025 },
  BY: { regionCode: 'BY', pppMultiplier: 0.28, year: 2025 },
  BZ: { regionCode: 'BZ', pppMultiplier: 0.54, year: 2025 },
  CA: { regionCode: 'CA', pppMultiplier: 0.90, year: 2025 },
  CD: { regionCode: 'CD', pppMultiplier: 0.47, year: 2021 },
  CF: { regionCode: 'CF', pppMultiplier: 0.45, year: 2025 },
  CG: { regionCode: 'CG', pppMultiplier: 0.40, year: 2025 },
  CH: { regionCode: 'CH', pppMultiplier: 1.28, year: 2025 },
  CI: { regionCode: 'CI', pppMultiplier: 0.39, year: 2025 },
  CL: { regionCode: 'CL', pppMultiplier: 0.51, year: 2025 },
  CM: { regionCode: 'CM', pppMultiplier: 0.36, year: 2025 },
  CO: { regionCode: 'CO', pppMultiplier: 0.41, year: 2025 },
  CR: { regionCode: 'CR', pppMultiplier: 0.62, year: 2025 },
  CV: { regionCode: 'CV', pppMultiplier: 0.54, year: 2025 },
  CY: { regionCode: 'CY', pppMultiplier: 0.67, year: 2025 },
  CZ: { regionCode: 'CZ', pppMultiplier: 0.67, year: 2025 },
  DE: { regionCode: 'DE', pppMultiplier: 0.81, year: 2025 },
  DJ: { regionCode: 'DJ', pppMultiplier: 0.50, year: 2025 },
  DK: { regionCode: 'DK', pppMultiplier: 1.04, year: 2025 },
  DM: { regionCode: 'DM', pppMultiplier: 0.58, year: 2025 },
  DO: { regionCode: 'DO', pppMultiplier: 0.38, year: 2025 },
  DZ: { regionCode: 'DZ', pppMultiplier: 0.32, year: 2025 },
  EC: { regionCode: 'EC', pppMultiplier: 0.44, year: 2025 },
  EE: { regionCode: 'EE', pppMultiplier: 0.76, year: 2025 },
  EG: { regionCode: 'EG', pppMultiplier: 0.16, year: 2025 },
  ER: { regionCode: 'ER', pppMultiplier: 0.34, year: 2021 },
  ES: { regionCode: 'ES', pppMultiplier: 0.69, year: 2025 },
  ET: { regionCode: 'ET', pppMultiplier: 0.23, year: 2025 },
  FI: { regionCode: 'FI', pppMultiplier: 0.91, year: 2025 },
  FJ: { regionCode: 'FJ', pppMultiplier: 0.39, year: 2025 },
  FM: { regionCode: 'FM', pppMultiplier: 0.93, year: 2022 },
  FR: { regionCode: 'FR', pppMultiplier: 0.83, year: 2025 },
  GA: { regionCode: 'GA', pppMultiplier: 0.48, year: 2025 },
  GB: { regionCode: 'GB', pppMultiplier: 0.92, year: 2025 },
  GD: { regionCode: 'GD', pppMultiplier: 0.62, year: 2025 },
  GE: { regionCode: 'GE', pppMultiplier: 0.40, year: 2025 },
  GH: { regionCode: 'GH', pppMultiplier: 0.42, year: 2025 },
  GM: { regionCode: 'GM', pppMultiplier: 0.29, year: 2024 },
  GN: { regionCode: 'GN', pppMultiplier: 0.42, year: 2025 },
  GR: { regionCode: 'GR', pppMultiplier: 0.66, year: 2025 },
  GT: { regionCode: 'GT', pppMultiplier: 0.45, year: 2025 },
  GW: { regionCode: 'GW', pppMultiplier: 0.39, year: 2025 },
  HK: { regionCode: 'HK', pppMultiplier: 0.74, year: 2025 },
  HN: { regionCode: 'HN', pppMultiplier: 0.49, year: 2025 },
  HR: { regionCode: 'HR', pppMultiplier: 0.59, year: 2025 },
  HT: { regionCode: 'HT', pppMultiplier: 1.02, year: 2025 },
  HU: { regionCode: 'HU', pppMultiplier: 0.58, year: 2025 },
  ID: { regionCode: 'ID', pppMultiplier: 0.31, year: 2025 },
  IE: { regionCode: 'IE', pppMultiplier: 1.02, year: 2025 },
  IL: { regionCode: 'IL', pppMultiplier: 1.06, year: 2025 },
  IN: { regionCode: 'IN', pppMultiplier: 0.23, year: 2025 },
  IQ: { regionCode: 'IQ', pppMultiplier: 0.42, year: 2025 },
  IS: { regionCode: 'IS', pppMultiplier: 1.30, year: 2025 },
  IT: { regionCode: 'IT', pppMultiplier: 0.73, year: 2025 },
  JM: { regionCode: 'JM', pppMultiplier: 0.62, year: 2025 },
  JO: { regionCode: 'JO', pppMultiplier: 0.45, year: 2025 },
  JP: { regionCode: 'JP', pppMultiplier: 0.69, year: 2025 },
  KE: { regionCode: 'KE', pppMultiplier: 0.35, year: 2025 },
  KG: { regionCode: 'KG', pppMultiplier: 0.34, year: 2025 },
  KH: { regionCode: 'KH', pppMultiplier: 0.37, year: 2025 },
  KM: { regionCode: 'KM', pppMultiplier: 0.58, year: 2025 },
  KN: { regionCode: 'KN', pppMultiplier: 0.80, year: 2023 },
  KR: { regionCode: 'KR', pppMultiplier: 0.62, year: 2025 },
  KW: { regionCode: 'KW', pppMultiplier: 0.60, year: 2025 },
  KZ: { regionCode: 'KZ', pppMultiplier: 0.37, year: 2025 },
  LA: { regionCode: 'LA', pppMultiplier: 0.29, year: 2025 },
  LB: { regionCode: 'LB', pppMultiplier: 0.65, year: 2025 },
  LC: { regionCode: 'LC', pppMultiplier: 0.59, year: 2025 },
  LK: { regionCode: 'LK', pppMultiplier: 0.27, year: 2025 },
  LR: { regionCode: 'LR', pppMultiplier: 0.53, year: 2025 },
  LT: { regionCode: 'LT', pppMultiplier: 0.62, year: 2025 },
  LU: { regionCode: 'LU', pppMultiplier: 0.99, year: 2025 },
  LV: { regionCode: 'LV', pppMultiplier: 0.62, year: 2025 },
  LY: { regionCode: 'LY', pppMultiplier: 0.37, year: 2024 },
  MA: { regionCode: 'MA', pppMultiplier: 0.42, year: 2025 },
  MD: { regionCode: 'MD', pppMultiplier: 0.51, year: 2025 },
  MK: { regionCode: 'MK', pppMultiplier: 0.41, year: 2025 },
  ML: { regionCode: 'ML', pppMultiplier: 0.33, year: 2025 },
  MM: { regionCode: 'MM', pppMultiplier: 0.29, year: 2021 },
  MN: { regionCode: 'MN', pppMultiplier: 0.33, year: 2025 },
  MO: { regionCode: 'MO', pppMultiplier: 0.62, year: 2025 },
  MT: { regionCode: 'MT', pppMultiplier: 0.69, year: 2025 },
  MU: { regionCode: 'MU', pppMultiplier: 0.44, year: 2025 },
  MV: { regionCode: 'MV', pppMultiplier: 0.62, year: 2025 },
  MX: { regionCode: 'MX', pppMultiplier: 0.59, year: 2025 },
  MY: { regionCode: 'MY', pppMultiplier: 0.33, year: 2025 },
  MZ: { regionCode: 'MZ', pppMultiplier: 0.40, year: 2025 },
  NA: { regionCode: 'NA', pppMultiplier: 0.41, year: 2025 },
  NE: { regionCode: 'NE', pppMultiplier: 0.34, year: 2025 },
  NG: { regionCode: 'NG', pppMultiplier: 0.21, year: 2025 },
  NI: { regionCode: 'NI', pppMultiplier: 0.37, year: 2025 },
  NL: { regionCode: 'NL', pppMultiplier: 0.87, year: 2025 },
  NO: { regionCode: 'NO', pppMultiplier: 0.96, year: 2025 },
  NP: { regionCode: 'NP', pppMultiplier: 0.29, year: 2021 },
  NZ: { regionCode: 'NZ', pppMultiplier: 0.90, year: 2025 },
  OM: { regionCode: 'OM', pppMultiplier: 0.47, year: 2025 },
  PA: { regionCode: 'PA', pppMultiplier: 0.50, year: 2025 },
  PE: { regionCode: 'PE', pppMultiplier: 0.54, year: 2025 },
  PG: { regionCode: 'PG', pppMultiplier: 0.67, year: 2025 },
  PH: { regionCode: 'PH', pppMultiplier: 0.36, year: 2025 },
  PK: { regionCode: 'PK', pppMultiplier: 0.23, year: 2025 },
  PL: { regionCode: 'PL', pppMultiplier: 0.55, year: 2025 },
  PT: { regionCode: 'PT', pppMultiplier: 0.65, year: 2025 },
  PY: { regionCode: 'PY', pppMultiplier: 0.38, year: 2025 },
  QA: { regionCode: 'QA', pppMultiplier: 0.76, year: 2024 },
  RO: { regionCode: 'RO', pppMultiplier: 0.49, year: 2025 },
  RS: { regionCode: 'RS', pppMultiplier: 0.51, year: 2025 },
  RU: { regionCode: 'RU', pppMultiplier: 0.37, year: 2025 },
  RW: { regionCode: 'RW', pppMultiplier: 0.26, year: 2025 },
  SA: { regionCode: 'SA', pppMultiplier: 0.50, year: 2025 },
  SB: { regionCode: 'SB', pppMultiplier: 0.92, year: 2025 },
  SC: { regionCode: 'SC', pppMultiplier: 0.57, year: 2025 },
  SE: { regionCode: 'SE', pppMultiplier: 0.91, year: 2025 },
  SG: { regionCode: 'SG', pppMultiplier: 0.78, year: 2025 },
  SI: { regionCode: 'SI', pppMultiplier: 0.67, year: 2025 },
  SK: { regionCode: 'SK', pppMultiplier: 0.64, year: 2025 },
  SL: { regionCode: 'SL', pppMultiplier: 0.31, year: 2025 },
  SN: { regionCode: 'SN', pppMultiplier: 0.39, year: 2025 },
  SO: { regionCode: 'SO', pppMultiplier: 0.40, year: 2021 },
  SR: { regionCode: 'SR', pppMultiplier: 0.42, year: 2025 },
  SV: { regionCode: 'SV', pppMultiplier: 0.47, year: 2025 },
  TD: { regionCode: 'TD', pppMultiplier: 0.38, year: 2025 },
  TG: { regionCode: 'TG', pppMultiplier: 0.38, year: 2025 },
  TH: { regionCode: 'TH', pppMultiplier: 0.32, year: 2025 },
  TJ: { regionCode: 'TJ', pppMultiplier: 0.32, year: 2025 },
  TM: { regionCode: 'TM', pppMultiplier: 0.24, year: 2021 },
  TN: { regionCode: 'TN', pppMultiplier: 0.33, year: 2025 },
  TO: { regionCode: 'TO', pppMultiplier: 0.78, year: 2025 },
  TR: { regionCode: 'TR', pppMultiplier: 0.45, year: 2025 },
  TT: { regionCode: 'TT', pppMultiplier: 0.57, year: 2025 },
  TZ: { regionCode: 'TZ', pppMultiplier: 0.26, year: 2025 },
  UA: { regionCode: 'UA', pppMultiplier: 0.28, year: 2025 },
  UG: { regionCode: 'UG', pppMultiplier: 0.36, year: 2025 },
  US: { regionCode: 'US', pppMultiplier: 1.0, year: 2025 },
  UY: { regionCode: 'UY', pppMultiplier: 0.72, year: 2025 },
  UZ: { regionCode: 'UZ', pppMultiplier: 0.28, year: 2025 },
  VN: { regionCode: 'VN', pppMultiplier: 0.29, year: 2025 },
  VU: { regionCode: 'VU', pppMultiplier: 1.02, year: 2025 },
  WS: { regionCode: 'WS', pppMultiplier: 0.68, year: 2025 },
  ZA: { regionCode: 'ZA', pppMultiplier: 0.43, year: 2025 },
  ZM: { regionCode: 'ZM', pppMultiplier: 0.33, year: 2025 },
  ZW: { regionCode: 'ZW', pppMultiplier: 0.64, year: 2021 },
};

/** Used for a region with no household figure (same value as the GDP index default), always with a warning */
export const DEFAULT_HOUSEHOLD_PPP_MULTIPLIER = 0.5;

/** The region's household PPP price level relative to the US, or the default for a region with none */
export function getHouseholdPppMultiplier(regionCode: string): number {
  return Object.hasOwn(HOUSEHOLD_PPP_INDEX, regionCode) ? HOUSEHOLD_PPP_INDEX[regionCode].pppMultiplier : DEFAULT_HOUSEHOLD_PPP_MULTIPLIER;
}

/** Whether the static index has a figure for the region */
export function hasHouseholdPppEntry(regionCode: string): boolean {
  return Object.hasOwn(HOUSEHOLD_PPP_INDEX, regionCode);
}
