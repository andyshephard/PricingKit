/**
 * The non-fatal notes `calculateRegionalPrice` attaches to a region's price
 * (`CalculatedPrice.warnings`, e.g. "Raised to the minimum price 19.00 TRY
 * (was 4.34 TRY)" or "Minimum price not enforced: no exchange rate for TRY"),
 * for the bulk modals' preview rows. A region flagged with an `error` has no
 * price to explain (the row says why instead), so it gets none.
 */
export function priceWarnings(price: { warnings?: readonly string[]; error?: unknown }): string[] {
  if (price.error) return [];
  return [...(price.warnings ?? [])];
}
