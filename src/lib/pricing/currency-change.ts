// Region billing currency changes, as read from the store's live data.
// An adapter reports each territory's billing currency now in
// `TerritoryPriceState.currency`; a current price stored in another currency
// means the store moved the territory to a new currency (Play: AR ARS -> USD).
// Such a price can't be re-sent as it is: it needs a price in the new
// currency, which a plan proposes and the user confirms. Never invented.

import type { PriceValue, ProductPriceState, TerritoryPriceState } from './model';

export interface CurrencyChange {
  territory: string;
  /** The currency the stored price is in */
  from: string;
  /** The currency the store bills the territory in now */
  to: string;
  /** The stored price (in `from`) */
  current: PriceValue;
}

/** The territory's currency change, if its stored price is in another currency than it is billed in now */
export function territoryCurrencyChange(state: TerritoryPriceState | undefined): CurrencyChange | undefined {
  if (!state?.current || !state.currency || state.current.currency === state.currency) return undefined;
  return { territory: state.territory, from: state.current.currency, to: state.currency, current: state.current };
}

/** Every territory of a product whose billing currency changed, sorted by territory */
export function currencyChanges(state: ProductPriceState): CurrencyChange[] {
  return Object.keys(state.territories)
    .sort()
    .map((territory) => territoryCurrencyChange(state.territories[territory]))
    .filter((change): change is CurrencyChange => change !== undefined);
}

/** "AR: billing now in USD (was ARS 9999)" */
export function describeCurrencyChange(change: CurrencyChange): string {
  return `${change.territory}: billing now in ${change.to} (was ${change.from} ${change.current.amount})`;
}
