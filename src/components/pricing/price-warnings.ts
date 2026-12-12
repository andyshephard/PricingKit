/**
 * The non-fatal notes `calculateRegionalPrice` attaches to a region's price
 * (`CalculatedPrice.warnings`, e.g. "TR: PPP data from 2019 is older than the
 * staleness limit; ..." or "XX: no PPP figure in the built-in index; ..."),
 * for the bulk modals' preview rows. A region flagged with an `error` has no
 * price to explain (the row says why instead), so it gets none.
 */
export function priceWarnings(price: { warnings?: readonly string[]; error?: unknown }): string[] {
  if (price.error) return [];
  return [...(price.warnings ?? [])];
}
