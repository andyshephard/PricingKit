import { describe, it, expect } from 'vitest';
import {
  ABOVE_STORE_MAXIMUM,
  BELOW_STORE_MINIMUM,
  checkPlayPriceRange,
  PLAY_NO_PURCHASE_REGIONS,
  PLAY_PRICE_RANGE_ROWS,
  PLAY_PRICE_RANGES,
  PLAY_PRICE_RANGES_PUBLISHED,
  PLAY_PRICE_RANGES_SOURCE_URL,
  PLAY_PRICE_RANGES_TRANSCRIBED,
  PLAY_REST_OF_WORLD_REGIONS,
  RANGE_NOT_CHECKED,
} from '../play-price-ranges';
import { compareDecimal, isDecimalString, normalizeDecimal } from '../decimal';
import { currencyScale } from '../rounding';
import { checkFreshness, DEFAULT_MAX_AGE_DAYS, REFERENCE_DATA } from '../freshness';

describe('Google Play price range table (transcribed 2026-12-14)', () => {
  it('has the 172 rows of the page, one per region', () => {
    expect(PLAY_PRICE_RANGE_ROWS).toHaveLength(172);
    const regions = PLAY_PRICE_RANGE_ROWS.map(([region]) => region);
    expect(new Set(regions).size).toBe(172);
    expect(Object.keys(PLAY_PRICE_RANGES)).toHaveLength(172);
    for (const region of regions) expect(region).toMatch(/^[A-Z]{2}$/);
  });

  it('keeps every amount as a decimal string whose decimals fit the currency, minimum below maximum', () => {
    for (const [region, currency, min, max] of PLAY_PRICE_RANGE_ROWS) {
      expect(currency, region).toMatch(/^[A-Z]{3}$/);
      for (const amount of [min, max]) {
        expect(isDecimalString(amount), `${region} ${amount}`).toBe(true);
        const decimals = normalizeDecimal(amount).split('.')[1]?.length ?? 0;
        expect(decimals, `${region} ${currency} ${amount}`).toBeLessThanOrEqual(currencyScale(currency));
      }
      expect(compareDecimal(min, '0'), region).toBe(1);
      expect(compareDecimal(min, max), region).toBe(-1);
    }
  });

  it('pins a few rows as published', () => {
    expect(PLAY_PRICE_RANGES.US).toEqual({ currency: 'USD', min: '0.05', max: '999.99' });
    expect(PLAY_PRICE_RANGES.JP).toEqual({ currency: 'JPY', min: '7', max: '155000' });
    expect(PLAY_PRICE_RANGES.JO).toEqual({ currency: 'JOD', min: '0.050', max: '710.000' });
    expect(PLAY_PRICE_RANGES.AR).toEqual({ currency: 'ARS', min: '74.75', max: '1494985.05' });
    expect(PLAY_PRICE_RANGES.GB).toEqual({ currency: 'GBP', min: '0.05', max: '810.00' });
    expect(PLAY_PRICE_RANGES.VN).toEqual({ currency: 'VND', min: '1300', max: '25430000' });
  });

  it('lists no range for regions without purchases or individual prices', () => {
    expect(PLAY_NO_PURCHASE_REGIONS).toEqual(['CU', 'IR', 'RU', 'SD', 'CN']);
    expect(PLAY_REST_OF_WORLD_REGIONS).toHaveLength(48);
    for (const region of [...PLAY_NO_PURCHASE_REGIONS, ...PLAY_REST_OF_WORLD_REGIONS]) expect(PLAY_PRICE_RANGES[region], region).toBeUndefined();
  });

  it('has a REFERENCE_DATA entry with the transcription date and the page version', () => {
    expect(PLAY_PRICE_RANGES_TRANSCRIBED).toBe('2026-12-14');
    expect(PLAY_PRICE_RANGES_PUBLISHED).toBe('2026-09-28');
    expect(PLAY_PRICE_RANGES_SOURCE_URL).toBe('https://play.google.com/supported-locations');
    expect(REFERENCE_DATA.playPriceRanges).toMatchObject({ id: 'playPriceRanges', asOf: '2026-12-14' });
    expect(REFERENCE_DATA.playPriceRanges.caveat).toContain('2026-09-28');
    expect(DEFAULT_MAX_AGE_DAYS.playPriceRanges).toBe(180);
    expect(checkFreshness(REFERENCE_DATA.playPriceRanges, new Date('2027-01-01T00:00:00Z')).stale).toBe(false);
    expect(checkFreshness(REFERENCE_DATA.playPriceRanges, new Date('2027-07-01T00:00:00Z')).stale).toBe(true);
  });
});

describe('checkPlayPriceRange', () => {
  it('accepts the minimum and the maximum themselves', () => {
    expect(checkPlayPriceRange('US', 'USD', '0.05').status).toBe('ok');
    expect(checkPlayPriceRange('US', 'USD', '999.99').status).toBe('ok');
    expect(checkPlayPriceRange('JO', 'JOD', '0.05').status).toBe('ok');
    expect(checkPlayPriceRange('JO', 'JOD', '710').status).toBe('ok');
  });

  it('below the minimum: BELOW_STORE_MINIMUM naming the minimum and currency', () => {
    expect(checkPlayPriceRange('US', 'USD', '0.04')).toMatchObject({
      status: 'belowMinimum',
      code: BELOW_STORE_MINIMUM,
      message: "US: USD 0.04 is below Google Play's minimum of USD 0.05 there",
    });
    expect(checkPlayPriceRange('JO', 'JOD', '0.049')).toMatchObject({ status: 'belowMinimum', message: "JO: JOD 0.049 is below Google Play's minimum of JOD 0.05 there" });
    expect(checkPlayPriceRange('JP', 'JPY', '6').status).toBe('belowMinimum');
    expect(checkPlayPriceRange('US', 'USD', '0').status).toBe('belowMinimum');
  });

  it('above the maximum: ABOVE_STORE_MAXIMUM, mentioning the raised limit', () => {
    const above = checkPlayPriceRange('GB', 'GBP', '810.01');
    expect(above).toMatchObject({ status: 'aboveMaximum', code: ABOVE_STORE_MAXIMUM });
    expect((above as { message: string }).message).toBe(
      "GB: GBP 810.01 is above Google Play's listed maximum of GBP 810; Google refuses it unless the account has the raised limit (USD 10,000 or the local equivalent)"
    );
  });

  it('another currency than the table lists: not checked, never converted', () => {
    const other = checkPlayPriceRange('AR', 'USD', '0.01');
    expect(other).toMatchObject({ status: 'otherCurrency', code: RANGE_NOT_CHECKED });
    expect((other as { message: string }).message).toBe("AR: priced in USD, but Google Play's published range is in ARS; its range wasn't checked");
  });

  it('a region without a range, or an unreadable amount: not checked', () => {
    expect(checkPlayPriceRange('RU', 'RUB', '1')).toEqual({ status: 'unknown', region: 'RU' });
    expect(checkPlayPriceRange('AF', 'USD', '0.01')).toEqual({ status: 'unknown', region: 'AF' });
    expect(checkPlayPriceRange('US', 'USD', 'abc')).toEqual({ status: 'unknown', region: 'US' });
  });
});
