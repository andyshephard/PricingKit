'use client';

// The "Custom" pricing strategy in the bulk pricing modals: a per-territory
// multiplier table the user types or pastes (GB=0.9 lines, or CSV with
// territory and multiplier columns, e.g. a price export with a multiplier
// column added). Territories the table leaves out are priced with their PPP
// multiplier, marked as filled, and can be copied into the table to edit
// (custom-fill.ts); nothing is priced at a silent 1.0.

import { useMemo, useState } from 'react';
import { SlidersHorizontal } from 'lucide-react';
import { Label } from '@/components/ui/label';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { Button } from '@/components/ui/button';
import { MultiplierCsvError, parseMultiplierText } from '@/lib/pricing';
import { appendFilledToTable, toAlpha2, type CustomPricing } from './custom-fill';

export interface CustomMultipliers {
  text: string;
  setText: (text: string) => void;
  /** Parsed table (alpha-2 -> multiplier), undefined while empty or invalid; price with customPricing() */
  table?: Record<string, string>;
  errors: string[];
}

export function useCustomMultipliers(): CustomMultipliers {
  const [text, setText] = useState('');
  return useMemo(() => {
    let table: Record<string, string> | undefined;
    let errors: string[] = [];
    if (text.trim() !== '') {
      try {
        table = parseMultiplierText(text);
      } catch (error) {
        errors = error instanceof MultiplierCsvError ? error.issues : ['the table could not be read'];
      }
    }
    return { text, setText, table, errors };
  }, [text]);
}

/** The strategy radio option, styled like the others in the modals */
export function CustomStrategyOption({ checked, onSelect }: { checked: boolean; onSelect: () => void }) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <label className="flex items-center gap-2 p-3 rounded-lg border cursor-pointer hover:bg-muted/50 transition-colors has-[:checked]:border-primary has-[:checked]:bg-primary/5">
          <input type="radio" name="strategy" value="custom" checked={checked} onChange={onSelect} className="sr-only" />
          <SlidersHorizontal className="h-4 w-4 shrink-0" />
          <span className="text-sm font-medium truncate">Custom</span>
        </label>
      </TooltipTrigger>
      <TooltipContent side="bottom" className="max-w-xs">
        <p className="font-medium">Custom multipliers</p>
        <p className="text-xs text-muted-foreground">
          Your own multiplier per territory, relative to the base region. Territories you leave out get their PPP multiplier, marked in the preview.
        </p>
      </TooltipContent>
    </Tooltip>
  );
}

/** The table input with its parse result, and the territories filled from PPP */
export function CustomMultipliersInput({ custom, baseRegion, pricing, id = 'custom-multipliers' }: { custom: CustomMultipliers; baseRegion: string; pricing?: CustomPricing; id?: string }) {
  const count = custom.table ? Object.keys(custom.table).length : 0;
  const filled = Object.keys(pricing?.filled ?? {});
  return (
    <div className="space-y-2">
      <Label htmlFor={id}>Custom multipliers</Label>
      <textarea
        id={id}
        value={custom.text}
        onChange={(e) => custom.setText(e.target.value)}
        rows={5}
        spellCheck={false}
        placeholder={'GB=0.9\nIN=0.4\nBR=0.55\n\nor paste CSV with "territory" and "multiplier" columns'}
        className="w-full rounded-md border border-input bg-transparent px-3 py-2 font-mono text-sm shadow-xs focus-visible:outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50"
        aria-invalid={custom.errors.length > 0}
      />
      {custom.errors.length > 0 ? (
        <ul className="text-xs text-destructive space-y-0.5" role="alert">
          {custom.errors.slice(0, 5).map((e) => (
            <li key={e}>{e}</li>
          ))}
        </ul>
      ) : (
        <p className="text-xs text-muted-foreground">
          {count > 0
            ? `${count} territories. Prices are the base price converted to each currency times its multiplier divided by ${toAlpha2(baseRegion)}'s (1 if not listed). Multipliers 0.01 to 10.`
            : 'One territory per line (alpha-2 code and multiplier). Territories you leave out get their PPP multiplier.'}
        </p>
      )}
      {filled.length > 0 && (
        <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground" data-testid="custom-filled">
          <span>
            {filled.length} {filled.length === 1 ? 'territory is' : 'territories are'} not in your table and {filled.length === 1 ? 'is' : 'are'} priced with
            {filled.length === 1 ? ' its' : ' their'} PPP multiplier relative to {toAlpha2(baseRegion)} (marked &quot;PPP fill&quot;).
            {filled.length > Object.keys(pricing!.copyable).length &&
              ` ${filled.length - Object.keys(pricing!.copyable).length} fall outside the table range 0.01 to 10 in your table's units and are priced from PPP without being copied.`}
          </span>
          <Button type="button" variant="outline" size="sm" disabled={Object.keys(pricing!.copyable).length === 0}
            onClick={() => custom.setText(appendFilledToTable(custom.text, pricing!.copyable))}>
            Copy into the table to edit
          </Button>
        </div>
      )}
    </div>
  );
}

/** "PPP fill" next to a filled region's multiplier in the preview */
export function FilledMarker({ note }: { note?: string }) {
  if (!note) return null;
  return (
    <span className="ml-1 text-xs text-muted-foreground" title={note}>
      PPP fill
    </span>
  );
}
