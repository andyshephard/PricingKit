import { AlertTriangle } from 'lucide-react';

/**
 * Shows a preview row's price warnings (see `priceWarnings`) under the new
 * price, as text rather than a tooltip so they are seen without hovering.
 */
export function RegionPriceWarnings({ warnings }: { warnings: readonly string[] }) {
  if (warnings.length === 0) return null;
  return (
    <ul className="mt-1 space-y-0.5 text-xs font-normal text-warn-foreground">
      {warnings.map((warning) => (
        <li key={warning} className="flex items-start justify-end gap-1">
          <AlertTriangle className="mt-0.5 h-3 w-3 shrink-0 text-change" aria-hidden="true" />
          <span>{warning}</span>
        </li>
      ))}
    </ul>
  );
}
