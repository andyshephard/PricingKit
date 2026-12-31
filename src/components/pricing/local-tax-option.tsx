'use client';

// "Include local tax so proceeds match" in the bulk pricing modals (PRI-265):
// off by default, per run. Ticked, each region's strategy price is multiplied
// by its tax factor over the base region's, from the store's own figures.

import { Checkbox } from '@/components/ui/checkbox';
import { Label } from '@/components/ui/label';
import type { LocalTaxSource } from '@/lib/pricing';
import type { LocalTaxState } from './local-tax';

const STORE_FIGURES: Record<LocalTaxSource, string> = {
  'app-store': "the App Store's own figures (customer price over proceeds, compared with the US)",
  'google-play': "Google Play's own tax figures per region",
};

export function LocalTaxOption({
  id,
  checked,
  onCheckedChange,
  store,
  state,
}: {
  id: string;
  checked: boolean;
  onCheckedChange: (checked: boolean) => void;
  store: LocalTaxSource;
  state: LocalTaxState;
}) {
  return (
    <div className="space-y-1">
      <div className="flex items-center gap-2">
        <Checkbox id={id} checked={checked} onCheckedChange={(value) => onCheckedChange(value === true)} />
        <Label htmlFor={id} className="text-sm font-medium cursor-pointer">
          Include local tax so proceeds match
        </Label>
      </div>
      <p className="text-xs text-muted-foreground">
        Prices include VAT/GST in most regions but not in the US. Ticked, each region&apos;s price is raised (or lowered) by its tax relative to the base region, from {STORE_FIGURES[store]}. Figures are used as
        they are; an unusual one gets a warning, and a region without one keeps its price without the adjustment.
      </p>
      {checked && state.pending && <p className="text-xs text-muted-foreground">Reading the store&apos;s tax figures…</p>}
      {checked && state.baseWarning && <p className="text-xs text-warn-foreground">{state.baseWarning}</p>}
    </div>
  );
}
