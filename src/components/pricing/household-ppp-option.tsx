'use client';

// The "Household PPP" strategy card in the bulk pricing modals (ppp-household:
// World Bank household final consumption PPP, beside the GDP-based PPP card).

import { ShoppingBasket } from 'lucide-react';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { householdPppSummary, type HouseholdPppInfo } from './ppp-source';

export function HouseholdPppStrategyOption({ checked, onSelect, info }: { checked: boolean; onSelect: () => void; info?: HouseholdPppInfo }) {
  const summary = householdPppSummary(info);
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <label className="flex items-center gap-2 p-3 rounded-lg border cursor-pointer hover:bg-muted/50 transition-colors has-[:checked]:border-primary has-[:checked]:bg-primary/5">
          <input type="radio" name="strategy" value="ppp-household" checked={checked} onChange={onSelect} className="sr-only" />
          <ShoppingBasket className="h-4 w-4 shrink-0" />
          <span className="text-sm font-medium truncate">Household PPP</span>
        </label>
      </TooltipTrigger>
      <TooltipContent side="bottom" className="max-w-xs">
        <p className="font-medium">Household consumption PPP</p>
        <p className="text-xs text-muted-foreground">
          PPP of what households buy (World Bank, private consumption), else the built-in household index. Follows consumer prices more closely than the GDP-based PPP strategy, which can suit consumer apps.
          Figures are used as they are; a region whose figure looks off gets a warning, never a different price.
        </p>
        {summary && <p className="text-xs text-muted-foreground mt-1">Data: {summary}</p>}
      </TooltipContent>
    </Tooltip>
  );
}
