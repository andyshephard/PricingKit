import { describe, it, expect, vi, beforeEach } from 'vitest';

const apiFetch = vi.fn();
const invalidateQueries = vi.fn();
let storePlatform: 'google' | 'apple' | null = 'apple';

vi.mock('@tanstack/react-query', () => ({
  useQuery: vi.fn(),
  useMutation: (options: unknown) => options,
  useQueryClient: () => ({ invalidateQueries }),
}));
vi.mock('@/store/auth-store', () => ({
  useAuthStore: (select: (state: { platform: typeof storePlatform }) => unknown) =>
    select({ platform: storePlatform }),
}));
vi.mock('@/lib/web/client', () => ({ apiFetch: (...args: unknown[]) => apiFetch(...args) }));
vi.mock('../use-streaming-mutation', () => ({ useStreamingMutation: vi.fn() }));

import { useDeleteBasePlanRegionPrice } from '../use-subscriptions';

type MutationOptions = {
  mutationFn: (vars: { productId: string; basePlanId: string; regionCode: string }) => Promise<unknown>;
  onSuccess: (data: unknown, vars: { productId: string }) => void;
};

describe('useDeleteBasePlanRegionPrice', () => {
  beforeEach(() => {
    apiFetch.mockReset();
    invalidateQueries.mockReset();
    storePlatform = 'apple';
    apiFetch.mockResolvedValue(new Response('{"success":true}', { status: 200 }));
  });

  it("sends a Google delete to the Google route when the auth store's platform is apple", async () => {
    const mutation = useDeleteBasePlanRegionPrice('google') as unknown as MutationOptions;
    await mutation.mutationFn({ productId: 'premium', basePlanId: 'monthly', regionCode: 'DE' });

    expect(apiFetch).toHaveBeenCalledTimes(1);
    const [url, init] = apiFetch.mock.calls[0];
    expect(url).toBe('/api/subscriptions/premium');
    expect(init.method).toBe('DELETE');
    expect(JSON.parse(init.body)).toEqual({ basePlanId: 'monthly', regionCode: 'DE' });

    mutation.onSuccess({}, { productId: 'premium' });
    const keys = invalidateQueries.mock.calls.map(([arg]) => arg.queryKey);
    expect(keys).toContainEqual(['subscriptions', 'google', 'premium']);
    expect(keys).not.toContainEqual(['apple', 'subscriptions']);
  });

  it('falls back to the auth store platform without an override', async () => {
    const mutation = useDeleteBasePlanRegionPrice() as unknown as MutationOptions;
    await mutation.mutationFn({ productId: 'premium', basePlanId: 'monthly', regionCode: 'DE' });
    expect(apiFetch.mock.calls[0][0]).toBe('/api/apple/subscriptions/premium');
  });
});
