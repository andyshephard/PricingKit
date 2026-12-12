// The live PPP source order per region: IMF WEO, then World Bank (then the
// caller's static index).
import { describe, it, expect } from 'vitest';
import { chooseLivePppFigures } from '../ppp-sources';

describe('chooseLivePppFigures', () => {
  const imf = { source: 'imf-weo' as const, figures: { US: { factor: 1, year: 2026 }, TR: { factor: 21, year: 2026 }, IN: { factor: 19.9, year: 2025 } } };
  const worldBank = { source: 'world-bank' as const, figures: { US: { factor: 1, year: 2024 }, TR: { factor: 12, year: 2024 }, MC: { factor: 0.9, year: 2023 } } };

  it('IMF first, World Bank for a country missing from the IMF, nothing for a country in neither', () => {
    const chosen = chooseLivePppFigures([worldBank, imf]);
    expect(chosen.TR).toEqual({ factor: 21, year: 2026, source: 'imf-weo' });
    expect(chosen.IN).toEqual({ factor: 19.9, year: 2025, source: 'imf-weo' });
    expect(chosen.MC).toEqual({ factor: 0.9, year: 2023, source: 'world-bank' });
    expect(chosen.GI).toBeUndefined();
  });

  it('the first source wins whatever its year (the stale policy then judges that figure)', () => {
    const old = { source: 'imf-weo' as const, figures: { ER: { factor: 15, year: 2019 } } };
    const newer = { source: 'world-bank' as const, figures: { ER: { factor: 16, year: 2021 } } };
    expect(chooseLivePppFigures([old, newer]).ER).toMatchObject({ source: 'imf-weo', year: 2019 });
  });

  it('falls through an unusable figure, and uses World Bank alone when the IMF failed', () => {
    const bad = { source: 'imf-weo' as const, figures: { TR: { factor: 0, year: 2026 }, IN: { factor: Number.NaN, year: 2026 } } };
    expect(chooseLivePppFigures([bad, worldBank]).TR).toMatchObject({ source: 'world-bank', factor: 12 });
    expect(chooseLivePppFigures([worldBank]).TR).toMatchObject({ source: 'world-bank' });
    expect(chooseLivePppFigures([])).toEqual({});
  });
});
