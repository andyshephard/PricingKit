import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { requireAppleAuth } from '@/middleware/auth';
import { AppleAdapter } from '@/lib/adapters/apple';
import { RequestBudget } from '@/lib/utils/request-budget';
import {
  ChangeSetValidationError,
  InvalidOfferSpecError,
  isCalendarDate,
  OfferLifecycleError,
  OfferRuleError,
  parseOfferSpec,
  SPEC_ROUNDINGS,
  strategyOfferRuleSchema,
  type OfferPricingRule,
  type OfferSpec,
  type ProductRef,
} from '@/lib/pricing';
import { appleErrorResponse } from '../../../../_lib/error-response';
import { withLiveRates } from '@/app/api/_lib/offer-strategy-rates';
import { rejectCrossSite, readJsonBody, LARGE_BODY_LIMIT } from '@/lib/request-guard';

const snap = z.enum(['nearest', 'floor', 'ceil']);
const rounding = z.enum(SPEC_ROUNDINGS).optional();

/**
 * The offer's pricing (the shared offer pricing picker, PRI-257): percent of
 * each territory's current price, a fixed price per territory, or an index
 * strategy from one territory's price (the core's strategy rule, as in an
 * offer plan spec). parseOfferSpec checks the rest.
 */
const pricing = z.discriminatedUnion('type', [
  z
    .object({ type: z.literal('percentOfCurrent'), percent: z.string().min(1).max(20), basis: z.enum(['perPeriod', 'totalOverDuration']), snap: snap.default('nearest'), rounding })
    .strict(),
  z
    .object({
      type: z.literal('fixed'),
      prices: z
        .record(z.string().regex(/^[A-Z]{2}$/, 'territory must be ISO 3166-1 alpha-2, e.g. "GB"'), z.string().min(1).max(24))
        .refine((r) => Object.keys(r).length > 0 && Object.keys(r).length <= 250, { message: 'give between 1 and 250 territories' }),
      rounding,
    })
    .strict(),
  strategyOfferRuleSchema,
]);
const rule = { pricing };

/** The offer kinds the web app can end and re-activate */
const lifecycleKind = z.enum(['apple.offerCode', 'apple.intro', 'apple.winBack']);

const bodySchema = z.discriminatedUnion('action', [
  z
    .object({
      action: z.literal('create'),
      offerCode: z.string().trim().min(1).max(64),
      name: z.string().trim().min(1).max(64),
      mode: z.enum(['PAY_UP_FRONT', 'PAY_AS_YOU_GO']),
      duration: z.enum(['P3D', 'P1W', 'P2W', 'P1M', 'P2M', 'P3M', 'P6M', 'P1Y']),
      periods: z.number().int().min(1).max(12).optional(),
      ...rule,
    })
    .strict(),
  z.object({ action: z.literal('updatePrices'), offer: z.string().min(1).max(200), ...rule }).strict(),
  // Ending / re-activating an offer code, introductory or win-back offer (never a promo: Apple has no switch for them)
  z.object({ action: z.literal('deactivate'), kind: lifecycleKind, offer: z.string().min(1).max(200), endDate: z.string().optional() }).strict(),
  z.object({ action: z.literal('activate'), kind: lifecycleKind, offer: z.string().min(1).max(200) }).strict(),
]);

// POST /api/apple/subscriptions/[id]/offers/plan
// Dry run: plans creating a promotional offer from a pricing rule (percent of
// current, fixed per territory, or an index strategy), re-pricing an existing
// one to a rule, or ending (deactivate) / re-activating
// an offer code, introductory or win-back offer (`planOfferLifecycle`; a
// refusal is 422 OFFER_LIFECYCLE_REFUSED, no plan). Reads only; returns the plan
// (pricingkit.changeset), its hash (what an apply must confirm) and the
// per-territory preview.
export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const crossSite = rejectCrossSite(request);
  if (crossSite) return crossSite;
  try {
    const auth = requireAppleAuth(request);
    if (!auth.ok) return auth.response;
    const { connection } = auth;

    const { id } = await params;
    if (!/^\d+$/.test(id)) {
      return NextResponse.json({ error: 'Use the numeric App Store Connect subscription ID' }, { status: 400 });
    }
    const read = await readJsonBody(request, LARGE_BODY_LIMIT);
    if (!read.ok) return read.response;
    const parsed = bodySchema.safeParse(read.body);
    if (!parsed.success) {
      return NextResponse.json({ error: parsed.error.issues.map((i) => `${i.path.join('.') || 'body'}: ${i.message}`).join('; ') }, { status: 400 });
    }
    const body = parsed.data;
    if (body.action === 'deactivate' || body.action === 'activate') {
      // Same rules as `pricingkit offer deactivate|activate`: an end date only to end an intro / win-back offer, and then required
      const dated = body.action === 'deactivate' && body.kind !== 'apple.offerCode';
      if (dated && !isCalendarDate(body.endDate)) {
        return NextResponse.json({ error: 'endDate: ending an introductory or win-back offer sets its end date, YYYY-MM-DD' }, { status: 400 });
      }
      if (!dated && body.action === 'deactivate' && body.endDate !== undefined) {
        return NextResponse.json({ error: 'endDate: only introductory and win-back offers have an end date' }, { status: 400 });
      }
    }
    const product: ProductRef = { platform: 'apple', type: 'subscription', id };
    const adapter = new AppleAdapter({ ...connection, budget: new RequestBudget() });
    // API keys reach every app of a team: the subscription must be in the selected app (X-PK-App) (APP_MISMATCH otherwise)
    await adapter.verifyProduct(product);
    if (body.action === 'deactivate' || body.action === 'activate') {
      try {
        const plan = await adapter.planOfferLifecycle({
          app: { bundleId: connection.bundleId },
          product,
          kind: body.kind,
          key: body.offer,
          action: body.action,
          ...(body.action === 'deactivate' && body.endDate ? { endDate: body.endDate } : {}),
        });
        return NextResponse.json({ changeSet: plan.changeSet, hash: plan.hash, entry: plan.entries[0] });
      } catch (error) {
        if (error instanceof OfferLifecycleError) return NextResponse.json({ error: error.message, code: 'OFFER_LIFECYCLE_REFUSED' }, { status: 422 });
        throw error;
      }
    }
    // A strategy rule is priced at the operator's exchange rates, as the bulk modals are (fallback table without them)
    const [pricing] = await withLiveRates([body.pricing as OfferPricingRule]);

    let spec: OfferSpec;
    if (body.action === 'create') {
      spec = {
        id: body.offerCode,
        name: body.name,
        productRef: product,
        kind: 'apple.promo',
        mode: body.mode,
        duration: body.duration,
        ...(body.mode === 'PAY_AS_YOU_GO' && body.periods ? { periods: body.periods } : {}),
        pricing,
        territories: 'all',
        syncWithBase: true,
      };
    } else {
      const existing = await adapter.fetchOffer(product, 'apple.promo', body.offer);
      if (!existing) return NextResponse.json({ error: 'Offer not found' }, { status: 404 });
      if (!existing.mode || !existing.duration) return NextResponse.json({ error: 'The offer has an unknown mode or duration' }, { status: 422 });
      spec = {
        id: existing.key,
        ...(existing.name ? { name: existing.name } : {}),
        productRef: product,
        kind: 'apple.promo',
        mode: existing.mode,
        duration: existing.duration,
        ...(existing.periods ? { periods: existing.periods } : {}),
        pricing,
        territories: 'all',
        syncWithBase: true,
      };
    }
    try {
      spec = parseOfferSpec(spec);
    } catch (error) {
      if (error instanceof InvalidOfferSpecError) return NextResponse.json({ error: error.problems.join('; ') }, { status: 400 });
      throw error;
    }

    const plan = await adapter.planOffers({ app: { bundleId: connection.bundleId }, offers: [spec] });
    return NextResponse.json({ changeSet: plan.changeSet, hash: plan.hash, entry: plan.entries[0] });
  } catch (error) {
    if (error instanceof OfferRuleError) return NextResponse.json({ error: error.message }, { status: 422 });
    if (error instanceof ChangeSetValidationError) return NextResponse.json({ error: error.issues.join('; ') }, { status: 422 });
    console.error('Error planning offer:', error);
    return appleErrorResponse(error, 'Failed to plan the offer');
  }
}
