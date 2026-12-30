'use client';

// The shared offer pricing picker (PRI-257): the same pricing options for
// offers as for base prices. StrategyFields (index strategy, base territory
// and price, rounding, the custom multiplier table with its PPP fills) and
// RoundingSelect are used by every offer dialog: the App Store promotional
// offer dialog through ApplePricingPicker (percent of current, fixed per
// territory, strategy), and each phase of the Google Play offer edit. The
// form logic lives in offer-pricing.ts.

import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { SPEC_ROUNDINGS, SPEC_STRATEGIES, type OfferStrategyPreview, type SpecRounding, type SpecStrategy } from '@/lib/pricing';
import { CustomMultipliersInput } from './custom-multipliers';
import {
  parseMultipliers,
  ROUNDING_LABELS,
  STRATEGY_LABELS,
  strategyFillPricing,
  type AppleOfferPricingForm,
  type StrategyForm,
} from './offer-pricing';

export function RoundingSelect({ id, value, onChange, label = 'Rounding' }: { id: string; value: SpecRounding; onChange: (value: SpecRounding) => void; label?: string }) {
  return (
    <div className="space-y-1">
      <Label htmlFor={id}>{label}</Label>
      <Select value={value} onValueChange={(v) => onChange(v as SpecRounding)}>
        <SelectTrigger id={id} className="w-48">
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {SPEC_ROUNDINGS.map((r) => (
            <SelectItem key={r} value={r}>
              {ROUNDING_LABELS[r]}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </div>
  );
}

/**
 * An index strategy for an offer: the offer's price in one territory (in the
 * offer's own unit: the total for a pay-up-front offer), spread to every
 * territory by the strategy, rounded, then snapped by the store's offer
 * rules. Custom: territories the table leaves out are priced from PPP; after
 * a preview they are listed and can be copied into the table.
 */
export function StrategyFields({
  idPrefix,
  form,
  onChange,
  preview,
  unit,
}: {
  idPrefix: string;
  form: StrategyForm;
  onChange: (form: StrategyForm) => void;
  /** The last plan's strategy preview, for the PPP fills */
  preview?: OfferStrategyPreview;
  /** What the base price is, e.g. "the total for the offer's duration" */
  unit?: string;
}) {
  const parsed = parseMultipliers(form.multipliers);
  return (
    <div className="w-full space-y-3">
      <div className="flex flex-wrap items-end gap-3">
        <div className="space-y-1">
          <Label htmlFor={`${idPrefix}-strategy`}>Strategy</Label>
          <Select value={form.strategy} onValueChange={(v) => onChange({ ...form, strategy: v as SpecStrategy })}>
            <SelectTrigger id={`${idPrefix}-strategy`} className="w-48">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {SPEC_STRATEGIES.map((s) => (
                <SelectItem key={s} value={s}>
                  {STRATEGY_LABELS[s]}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
        <div className="space-y-1">
          <Label htmlFor={`${idPrefix}-base-territory`}>Base territory</Label>
          <Input
            id={`${idPrefix}-base-territory`}
            className="w-20 font-mono uppercase"
            maxLength={2}
            value={form.baseTerritory}
            onChange={(e) => onChange({ ...form, baseTerritory: e.target.value.trim().toUpperCase() })}
          />
        </div>
        <div className="space-y-1">
          <Label htmlFor={`${idPrefix}-base-amount`}>Offer price there</Label>
          <Input id={`${idPrefix}-base-amount`} className="w-28 font-mono" inputMode="decimal" value={form.baseAmount} onChange={(e) => onChange({ ...form, baseAmount: e.target.value.trim() })} />
        </div>
        <RoundingSelect id={`${idPrefix}-strategy-rounding`} value={form.rounding} onChange={(rounding) => onChange({ ...form, rounding })} />
      </div>
      <p className="text-xs text-muted-foreground">
        The offer price in {form.baseTerritory || 'the base territory'}, in its billing currency{unit ? ` (${unit})` : ''}, is spread to every territory by the
        strategy (multiplier relative to the base territory, the operator&apos;s exchange rates, else PricingKit&apos;s fallback rates or the store&apos;s own
        conversion; never a rate of 1), rounded, then made a valid store price. The preview shows each territory&apos;s multiplier and source.
      </p>
      {form.strategy === 'custom' && (
        <CustomMultipliersInput
          id={`${idPrefix}-multipliers`}
          custom={{ text: form.multipliers, setText: (multipliers) => onChange({ ...form, multipliers }), table: parsed.table, errors: parsed.errors }}
          baseRegion={form.baseTerritory || 'US'}
          pricing={strategyFillPricing(preview)}
        />
      )}
    </div>
  );
}

const APPLE_TYPES: Array<[AppleOfferPricingForm['type'], string]> = [
  ['percentOfCurrent', '% of current price'],
  ['fixed', 'Fixed price per territory'],
  ['strategy', 'Index strategy'],
];

/**
 * An offer's pricing: percent of current, fixed per territory, or an index
 * strategy; then snapped to price points. The App Store promotional offer
 * dialog shows it whole; in-app purchase offers (one charge, no billing
 * period) hide the basis, and Google Play ones the snap (Play has no ladder).
 */
export function ApplePricingPicker({
  form,
  onChange,
  preview,
  payUpFront,
  inApp,
}: {
  form: AppleOfferPricingForm;
  onChange: (form: AppleOfferPricingForm) => void;
  preview?: OfferStrategyPreview;
  payUpFront: boolean;
  /** In-app purchase offers: no basis; `snap` false for Google Play */
  inApp?: { snap: boolean };
}) {
  const showSnap = !inApp || inApp.snap;
  const unit = inApp ? 'the offer price' : payUpFront ? 'the total for the offer’s duration' : 'per billing period';
  return (
    <div className="flex w-full flex-wrap items-end gap-3">
      <div className="space-y-1">
        <Label htmlFor="offer-pricing-type">Pricing</Label>
        <Select value={form.type} onValueChange={(v) => onChange({ ...form, type: v as AppleOfferPricingForm['type'] })}>
          <SelectTrigger id="offer-pricing-type" className="w-56">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {APPLE_TYPES.map(([value, label]) => (
              <SelectItem key={value} value={value}>
                {label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>
      {form.type === 'percentOfCurrent' && (
        <>
          <div className="space-y-1">
            <Label htmlFor="offer-rule-pct">Percent of current price</Label>
            <Input id="offer-rule-pct" className="w-24" inputMode="decimal" value={form.percent} onChange={(e) => onChange({ ...form, percent: e.target.value.trim() })} />
          </div>
          {!inApp && (
            <div className="space-y-1">
              <Label htmlFor="offer-rule-basis">Basis</Label>
              <Select value={form.basis} onValueChange={(v) => onChange({ ...form, basis: v as AppleOfferPricingForm['basis'] })}>
                <SelectTrigger id="offer-rule-basis" className="w-48">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="perPeriod">Per billing period</SelectItem>
                  <SelectItem value="totalOverDuration">Total over offer duration</SelectItem>
                </SelectContent>
              </Select>
            </div>
          )}
        </>
      )}
      {(form.type === 'percentOfCurrent' || form.type === 'fixed') && (
        <RoundingSelect id="offer-rule-rounding" value={form.rounding} onChange={(rounding) => onChange({ ...form, rounding })} />
      )}
      {showSnap && (
        <div className="space-y-1">
          <Label htmlFor="offer-rule-snap">Snap</Label>
          <Select value={form.snap} onValueChange={(v) => onChange({ ...form, snap: v as AppleOfferPricingForm['snap'] })}>
            <SelectTrigger id="offer-rule-snap" className="w-32">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="nearest">Nearest</SelectItem>
              <SelectItem value="floor">Round down</SelectItem>
              <SelectItem value="ceil">Round up</SelectItem>
            </SelectContent>
          </Select>
        </div>
      )}
      {form.type === 'fixed' && (
        <div className="w-full space-y-1">
          <Label htmlFor="offer-rule-fixed">Offer prices</Label>
          <textarea
            id="offer-rule-fixed"
            value={form.fixed}
            onChange={(e) => onChange({ ...form, fixed: e.target.value })}
            rows={4}
            spellCheck={false}
            placeholder={'US=19.99\nGB=15.99\nJP=2900'}
            className="w-full rounded-md border border-input bg-transparent px-3 py-2 font-mono text-sm shadow-xs focus-visible:outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50"
          />
          <p className="text-xs text-muted-foreground">
            One territory per line, each in its own billing currency{!inApp && payUpFront ? ', the total for the offer’s duration' : ''}
            {showSnap ? '; snapped to that territory’s price points' : ''}. Territories you leave out get no offer price.
          </p>
        </div>
      )}
      {form.type === 'strategy' && (
        <StrategyFields
          idPrefix="offer-rule"
          form={form.strategy}
          onChange={(strategy) => onChange({ ...form, strategy })}
          preview={preview}
          unit={unit}
        />
      )}
    </div>
  );
}
