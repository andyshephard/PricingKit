import { describe, it, expect, vi, afterEach } from 'vitest';
import { Harness, findAll, textOf } from '@/components/__tests__/fixtures/hook-harness';
import { endingOfferResource, PRODUCT, retentionOfferResource } from '@/lib/adapters/__tests__/fake-play-offers';
import { parsePlayOffer } from '@/lib/google-play/offers';

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>();
  const { hooks } = await import('@/components/__tests__/fixtures/hook-harness');
  return { ...actual, ...hooks, default: { ...actual, ...hooks } };
});
vi.mock('@/hooks/use-play-subscription-offers', () => ({ usePlaySubscriptionOffers: vi.fn() }));

const { OfferItem } = await import('../play-subscription-offers');
const { Badge } = await import('@/components/ui/badge');

const render = (raw: Record<string, unknown>) => new Harness(OfferItem, { offer: parsePlayOffer(raw, { productId: PRODUCT, basePlanId: 'annual' }), productId: PRODUCT }).render().tree;
const badges = (tree: unknown) => findAll(tree, (el) => el.type === Badge).map(textOf);

afterEach(() => {
  vi.useRealTimers();
});

describe('PlaySubscriptionOffers offer card: start and end times (PRI-248)', () => {
  it('shows the end date of an offer that is still running, without an Ended badge', () => {
    vi.useFakeTimers({ now: new Date('2027-01-15T00:00:00Z') });
    const tree = render(endingOfferResource('2027-01-31T00:00:00Z', '2026-12-01T00:00:00Z'));
    expect(textOf(tree)).toContain('Started 2026-12-01 · Ends 2027-01-31 (UTC)');
    expect(textOf(tree)).not.toMatch(/unknown field|problem/);
    expect(badges(tree)).toEqual(['Active', 'rc-customer-center', 'rc-ignore-offer']);
  });

  it('labels an offer past its end time as ended', () => {
    vi.useFakeTimers({ now: new Date('2027-02-01T00:00:00Z') });
    const tree = render(endingOfferResource('2027-01-31T00:00:00Z'));
    expect(textOf(tree)).toContain('Ended 2027-01-31 (UTC): no longer available to new subscribers');
    expect(badges(tree).slice(0, 2)).toEqual(['Active', 'Ended']);
  });

  it('shows no dates for an offer without them', () => {
    const tree = render(retentionOfferResource());
    expect(textOf(tree)).not.toMatch(/Ends|Ended|Starts|Started/);
    expect(badges(tree)).not.toContain('Ended');
  });
});
