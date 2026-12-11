'use client';

import type { ReactNode } from 'react';
import { AlertTriangle } from 'lucide-react';
import type { Money } from '@/lib/google-play/types';
import { describeStoredCurrencyChange, storedCurrencyChanges } from './region-currency';

/**
 * Flags regions Google Play moved to a new billing currency (e.g. AR from ARS
 * to USD): their stored price can't be sent back, so every other edit to this
 * product or base plan is refused (by PricingKit, or for a one-time product on
 * an older regions version by Google Play, which may also accept it) until each
 * has a price in the new currency.
 * Nothing is priced automatically: the person sets the new price below.
 * `children` replaces the closing instruction (the bulk modals price the
 * region in the new currency themselves).
 */
export function RegionCurrencyNotice({
  prices,
  currencies,
  children,
}: {
  prices: Record<string, Money | undefined>;
  currencies: Record<string, string> | undefined;
  children?: ReactNode;
}) {
  const changes = storedCurrencyChanges(prices, currencies);
  if (changes.length === 0) return null;
  return (
    <div role="status" className="rounded-md border border-warn-border bg-warn p-4 text-sm text-warn-foreground">
      <p className="flex items-center gap-2 font-medium">
        <AlertTriangle className="h-4 w-4 text-change" aria-hidden="true" />
        Google Play changed the billing currency of {changes.length === 1 ? 'a region' : `${changes.length} regions`}
      </p>
      <ul className="mt-2 space-y-1">
        {changes.map((change) => (
          <li key={change.region} className="font-mono text-xs">
            {describeStoredCurrencyChange(change)}
          </li>
        ))}
      </ul>
      {children ?? (
      <p className="mt-2">
        Set a new price for {changes.map((c) => c.region).join(', ')} in the new currency below and save it, alone or with other changes.
        Until then other price edits here are refused, by PricingKit or by Google Play. Nothing is converted for you.
      </p>
      )}
    </div>
  );
}

/** Small badge for a region row whose billing currency changed */
export function RegionCurrencyBadge({ to }: { to: string }) {
  return (
    <span className="ml-2 rounded border border-warn-border bg-warn px-1.5 py-0.5 text-xs text-warn-foreground" title={`Google Play bills this region in ${to} now`}>
      billing now in {to}
    </span>
  );
}
