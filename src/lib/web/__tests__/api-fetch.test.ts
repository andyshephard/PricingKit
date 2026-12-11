import { describe, it, expect, vi, beforeEach } from 'vitest';
import { APPLE_APPLY_MIN_VALID_SECONDS, BrowserKeyError, GOOGLE_APPLY_MIN_VALID_SECONDS, type TokenOptions } from '@/lib/browser-keys';
import { createApiFetch, planRoute, type ApiFetchDeps, type TokenProvider } from '../api-fetch';

const NOW = Date.parse('2030-01-01T12:00:00Z');

/** Token provider that hands out apple-1, apple-2, ... and records each request's options */
function fakeKeys() {
  let apple = 0;
  let google = 0;
  let offset = 0;
  const calls: Array<{ platform: 'apple' | 'google'; options: TokenOptions }> = [];
  const keys: TokenProvider & { calls: typeof calls; offsets: number[] } = {
    calls,
    offsets: [],
    getAppleToken: vi.fn(async (options: TokenOptions = {}) => {
      calls.push({ platform: 'apple', options });
      return `apple-${++apple}`;
    }),
    getGoogleAccessToken: vi.fn(async (options: TokenOptions = {}) => {
      calls.push({ platform: 'google', options });
      return `google-${++google}`;
    }),
    setClockOffsetMs: vi.fn((ms: number) => {
      offset = ms;
      keys.offsets.push(ms);
    }),
    getClockOffsetMs: () => offset,
  };
  return keys;
}

type Sent = { url: string; method: string; headers: Headers; body?: BodyInit | null };

function setup(responses: Array<(sent: Sent) => Response>, overrides: Partial<ApiFetchDeps> = {}) {
  const keys = fakeKeys();
  const sent: Sent[] = [];
  const onAuthFailure = vi.fn();
  const queue = [...responses];
  const deps: ApiFetchDeps = {
    keys: () => keys,
    fetch: vi.fn(async (input: string, init: RequestInit) => {
      const request = { url: input, method: init.method ?? 'GET', headers: new Headers(init.headers), body: init.body };
      sent.push(request);
      const next = queue.shift();
      return next ? next(request) : Response.json({ ok: true });
    }),
    activeApp: (platform) => (platform === 'apple' ? 'com.example.ios' : 'com.example.android'),
    activePlatform: () => 'apple',
    oerKey: () => null,
    onAuthFailure,
    now: () => NOW,
    ...overrides,
  };
  return { apiFetch: createApiFetch(deps), keys, sent, onAuthFailure };
}

const ok = () => Response.json({ ok: true });
/** A 401 from the server's own auth check (marked as a precheck) */
const unauthorized = (code: string, date?: string) => () =>
  Response.json({ error: 'no', code, stage: 'precheck' }, { status: 401, headers: { 'X-PK-Auth-Stage': 'precheck', ...(date ? { Date: date } : {}) } });
/** A 401 the store gave after the route started (no precheck marker), whatever its code */
const storeRefused = (code = 'STORE_REFUSED_TOKEN') => () => Response.json({ error: 'no', code }, { status: 401 });

beforeEach(() => {
  vi.restoreAllMocks();
});

describe('planRoute', () => {
  const plan = (path: string) => planRoute(new URL(path, 'http://localhost'));
  it('maps each /api route to its store and whether it needs an app', () => {
    expect(plan('/api/apple/products')).toEqual({ platform: 'apple', needsApp: true, publicData: false });
    expect(plan('/api/apple/subscriptions/1/offers/apply')).toMatchObject({ platform: 'apple', needsApp: true });
    expect(plan('/api/apple/apps')).toMatchObject({ platform: 'apple', needsApp: false });
    expect(plan('/api/apple/auth')).toMatchObject({ platform: 'apple', needsApp: false });
    expect(plan('/api/apple/active-app')).toMatchObject({ platform: 'apple', needsApp: false });
    expect(plan('/api/products/sku')).toMatchObject({ platform: 'google', needsApp: true });
    expect(plan('/api/subscriptions')).toMatchObject({ platform: 'google', needsApp: true });
    expect(plan('/api/bulk')).toMatchObject({ platform: 'google', needsApp: true });
    expect(plan('/api/auth')).toMatchObject({ platform: 'google', needsApp: true });
    expect(plan('/api/active-app')).toMatchObject({ platform: 'google', needsApp: false });
    expect(plan('/api/export?platform=apple&type=inapp&id=x')).toMatchObject({ platform: 'apple', needsApp: true });
    expect(plan('/api/export?platform=google&type=inapp&id=x')).toMatchObject({ platform: 'google', needsApp: true });
    expect(plan('/api/ppp')).toEqual({ platform: null, needsApp: false, publicData: true });
    expect(plan('/api/exchange-rates?refresh=true')).toMatchObject({ publicData: true });
    expect(plan('/api/settings/exchange-rates')).toEqual({ platform: null, needsApp: false, publicData: false });
    // Look-alike prefixes are not store routes
    expect(plan('/api/productsx')).toMatchObject({ platform: null });
  });
});

describe('apiFetch headers', () => {
  it('sends the Apple token and app on Apple routes, the Google token and package on Google routes', async () => {
    const { apiFetch, sent } = setup([]);
    await apiFetch('/api/apple/products');
    await apiFetch('/api/products');
    expect(sent[0].headers.get('x-pk-apple-token')).toBe('apple-1');
    expect(sent[0].headers.get('x-pk-app')).toBe('com.example.ios');
    expect(sent[0].headers.get('x-pk-google-token')).toBeNull();
    expect(sent[1].headers.get('x-pk-google-token')).toBe('google-1');
    expect(sent[1].headers.get('x-pk-app')).toBe('com.example.android');
    expect(sent[1].headers.get('x-pk-apple-token')).toBeNull();
  });

  it('sends no app where the route takes none, and honours overrides', async () => {
    const { apiFetch, sent } = setup([]);
    await apiFetch('/api/apple/apps');
    await apiFetch('/api/auth', { method: 'POST', app: 'com.example.new' });
    expect(sent[0].headers.get('x-pk-app')).toBeNull();
    expect(sent[1].headers.get('x-pk-app')).toBe('com.example.new');
  });

  it('asks for a long-lived token on writes and exports, a normal one on reads', async () => {
    const { apiFetch, keys } = setup([]);
    await apiFetch('/api/apple/products');
    await apiFetch('/api/apple/subscriptions/1/offers/apply', { method: 'POST', body: '{}' });
    await apiFetch('/api/bulk', { method: 'POST', body: '{}' });
    await apiFetch('/api/export?platform=apple&type=inapp&id=x');
    expect(keys.calls.map((c) => c.options.minValidSeconds)).toEqual([undefined, APPLE_APPLY_MIN_VALID_SECONDS, GOOGLE_APPLY_MIN_VALID_SECONDS, APPLE_APPLY_MIN_VALID_SECONDS]);
  });

  it('public data routes get the OER key with a store token, and a store token on refresh', async () => {
    const withKey = setup([], { oerKey: () => '0123456789abcdef0123456789abcdef' });
    await withKey.apiFetch('/api/ppp');
    expect(withKey.sent[0].headers.get('x-pk-oer-key')).toBe('0123456789abcdef0123456789abcdef');
    expect(withKey.sent[0].headers.get('x-pk-apple-token')).toBe('apple-1');

    const noKey = setup([]);
    await noKey.apiFetch('/api/ppp');
    await noKey.apiFetch('/api/exchange-rates?refresh=true');
    expect(noKey.sent[0].headers.get('x-pk-apple-token')).toBeNull();
    expect(noKey.sent[0].headers.get('x-pk-oer-key')).toBeNull();
    expect(noKey.sent[1].headers.get('x-pk-apple-token')).toBe('apple-1');
    expect(noKey.keys.calls).toHaveLength(1);
  });

  it('leaves other routes alone', async () => {
    const { apiFetch, sent, keys } = setup([]);
    await apiFetch('/api/settings/exchange-rates');
    expect([...sent[0].headers.keys()]).toEqual([]);
    expect(keys.calls).toHaveLength(0);
  });
});

describe('apiFetch on 401', () => {
  it('retries a read once with a new token, passing the refused one as rejected', async () => {
    const { apiFetch, sent, keys, onAuthFailure } = setup([storeRefused(), ok]);
    const response = await apiFetch('/api/apple/products');
    expect(response.status).toBe(200);
    expect(sent.map((s) => s.headers.get('x-pk-apple-token'))).toEqual(['apple-1', 'apple-2']);
    expect(keys.calls[1].options).toEqual({ rejected: 'apple-1' });
    expect(onAuthFailure).not.toHaveBeenCalled();
  });

  it('corrects the clock from the Date header when it is clearly off', async () => {
    const serverAhead = new Date(NOW + 5 * 60 * 1000).toUTCString();
    const { apiFetch, keys } = setup([unauthorized('TOKEN_EXPIRED', serverAhead), ok]);
    await apiFetch('/api/apple/products');
    expect(keys.offsets).toEqual([5 * 60 * 1000]);

    const close = setup([unauthorized('TOKEN_EXPIRED', new Date(NOW + 2000).toUTCString()), ok]);
    await close.apiFetch('/api/apple/products');
    expect(close.keys.offsets).toEqual([]);
  });

  it('takes the clock only from precheck CLOCK_SKEW / TOKEN_EXPIRED, never from other 401s', async () => {
    const far = new Date(NOW + 5 * 60 * 1000).toUTCString();
    const unmarked = () => Response.json({ error: 'no', code: 'CLOCK_SKEW' }, { status: 401, headers: { Date: far } });
    for (const responses of [[storeRefused(), ok], [unmarked, ok], [unauthorized('INVALID_TOKEN', far), ok], [unauthorized('TOKEN_TOO_SHORT', far), ok]]) {
      const { apiFetch, keys } = setup(responses);
      await apiFetch('/api/apple/products');
      expect(keys.offsets).toEqual([]);
    }
  });

  it("shows the browser's clock error without the Connect prompt", async () => {
    const { apiFetch, keys, sent, onAuthFailure } = setup([]);
    vi.mocked(keys.getAppleToken).mockRejectedValueOnce(new BrowserKeyError('clock', "This computer's clock seems to be more than 10 minutes off."));
    const response = await apiFetch('/api/apple/products');
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ code: 'LOCAL_CLOCK', error: expect.stringMatching(/clock/) });
    expect(sent).toHaveLength(0);
    expect(onAuthFailure).not.toHaveBeenCalled();
  });

  it('re-signs with minValidSeconds on TOKEN_TOO_SHORT', async () => {
    const { apiFetch, keys } = setup([unauthorized('TOKEN_TOO_SHORT'), ok]);
    await apiFetch('/api/apple/products');
    expect(keys.calls[1].options).toEqual({ rejected: 'apple-1', minValidSeconds: APPLE_APPLY_MIN_VALID_SECONDS });
  });

  it('a fresh token still TOKEN_TOO_SHORT means a slow clock: take the offset, no Connect prompt', async () => {
    const serverAhead = new Date(NOW + 15 * 60 * 1000).toUTCString();
    const { apiFetch, keys, onAuthFailure } = setup([unauthorized('TOKEN_TOO_SHORT', serverAhead), unauthorized('TOKEN_TOO_SHORT', serverAhead)]);
    await apiFetch('/api/apple/app-price', { method: 'PATCH', body: '{}' });
    expect(keys.offsets).toEqual([15 * 60 * 1000]);
    expect(onAuthFailure).not.toHaveBeenCalled();
  });

  it('after a slow-clock TOKEN_TOO_SHORT, signs once more: LOCAL_CLOCK over 10 minutes, the write goes through under it', async () => {
    const fifteen = new Date(NOW + 15 * 60 * 1000).toUTCString();
    const far = setup([unauthorized('TOKEN_TOO_SHORT', fifteen), unauthorized('TOKEN_TOO_SHORT', fifteen)]);
    vi.mocked(far.keys.getAppleToken)
      .mockResolvedValueOnce('apple-1')
      .mockResolvedValueOnce('apple-2')
      .mockRejectedValueOnce(new BrowserKeyError('clock', "This computer's clock seems to be more than 10 minutes off."));
    const refused = await far.apiFetch('/api/apple/app-price', { method: 'PATCH', body: '{}' });
    expect(refused.status).toBe(400);
    expect((await refused.json()).code).toBe('LOCAL_CLOCK');
    expect(far.sent).toHaveLength(2);
    expect(far.onAuthFailure).not.toHaveBeenCalled();

    const nine = new Date(NOW + 9.5 * 60 * 1000).toUTCString();
    const near = setup([unauthorized('TOKEN_TOO_SHORT', nine), unauthorized('TOKEN_TOO_SHORT', nine), ok]);
    const response = await near.apiFetch('/api/apple/app-price', { method: 'PATCH', body: '{"a":1}' });
    expect(response.status).toBe(200);
    expect(near.sent).toHaveLength(3);
    expect(near.sent[2].body).toBe('{"a":1}');
    expect(near.keys.calls[2].options).toEqual({ rejected: 'apple-2', minValidSeconds: APPLE_APPLY_MIN_VALID_SECONDS });
    expect(near.onAuthFailure).not.toHaveBeenCalled();
  });

  it('still takes the clock from a second CLOCK_SKEW, without signing a third time', async () => {
    const serverAhead = new Date(NOW + 5 * 60 * 1000).toUTCString();
    const { apiFetch, keys, sent, onAuthFailure } = setup([storeRefused(), unauthorized('CLOCK_SKEW', serverAhead), ok]);
    const response = await apiFetch('/api/apple/products');
    expect(response.status).toBe(401);
    expect(keys.offsets).toEqual([5 * 60 * 1000]);
    expect(sent).toHaveLength(2);
    expect(onAuthFailure).toHaveBeenCalledWith('apple');
  });

  it('a second TOKEN_TOO_SHORT that the Date header does not explain still prompts to connect, after one retry', async () => {
    for (const date of [undefined, new Date(NOW + 2000).toUTCString(), new Date(NOW - 15 * 60 * 1000).toUTCString()]) {
      const { apiFetch, keys, sent, onAuthFailure } = setup([unauthorized('TOKEN_TOO_SHORT', date), unauthorized('TOKEN_TOO_SHORT', date), ok]);
      const response = await apiFetch('/api/apple/app-price', { method: 'PATCH', body: '{}' });
      expect(response.status).toBe(401);
      expect(sent).toHaveLength(2);
      expect(keys.offsets).toEqual([]);
      expect(onAuthFailure).toHaveBeenCalledWith('apple');
    }
  });

  it('retries a write only when the server auth check refused it', async () => {
    const preCheck = setup([unauthorized('TOKEN_TOO_SHORT'), ok]);
    const retried = await preCheck.apiFetch('/api/apple/subscriptions/1/offers/apply', { method: 'POST', body: '{"a":1}' });
    expect(retried.status).toBe(200);
    expect(preCheck.sent).toHaveLength(2);
    expect(preCheck.sent[1].body).toBe('{"a":1}');

    // Refused by the store after the route started: not replayed, Connect prompt
    const upstream = setup([storeRefused()]);
    const refused = await upstream.apiFetch('/api/apple/subscriptions/1/offers/apply', { method: 'POST', body: '{}' });
    expect(refused.status).toBe(401);
    expect(upstream.sent).toHaveLength(1);
    expect(upstream.onAuthFailure).toHaveBeenCalledWith('apple');
  });

  it('never retries a write on an unmarked 401, even one whose code looks like a precheck code', async () => {
    for (const code of ['INVALID_TOKEN', 'TOKEN_TOO_SHORT', 'NOT_AUTHENTICATED']) {
      const { apiFetch, sent, onAuthFailure } = setup([storeRefused(code), ok]);
      const response = await apiFetch('/api/apple/app-price', { method: 'PATCH', body: '{}' });
      expect(response.status).toBe(401);
      expect(sent).toHaveLength(1);
      expect(onAuthFailure).toHaveBeenCalledWith('apple');
    }
  });

  it('CLOCK_SKEW: corrects the clock from Date and retries, writes included', async () => {
    const serverBehind = new Date(NOW - 10 * 60 * 1000).toUTCString();
    const { apiFetch, sent, keys } = setup([unauthorized('CLOCK_SKEW', serverBehind), ok]);
    const response = await apiFetch('/api/apple/subscriptions/1/offers/apply', { method: 'POST', body: '{}' });
    expect(response.status).toBe(200);
    expect(keys.offsets).toEqual([-10 * 60 * 1000]);
    expect(sent).toHaveLength(2);
    expect(keys.calls[1].options).toMatchObject({ rejected: 'apple-1' });
  });

  it('prompts to connect after a second 401, and retries only once', async () => {
    const { apiFetch, sent, onAuthFailure } = setup([unauthorized('INVALID_TOKEN'), unauthorized('INVALID_TOKEN'), ok]);
    const response = await apiFetch('/api/products');
    expect(response.status).toBe(401);
    expect(sent).toHaveLength(2);
    expect(onAuthFailure).toHaveBeenCalledWith('google');
  });

  it('can keep quiet for the connect flow, which shows its own message', async () => {
    const { apiFetch, onAuthFailure } = setup([unauthorized('INVALID_TOKEN'), unauthorized('INVALID_TOKEN')]);
    await apiFetch('/api/apple/auth', { method: 'POST', quietAuthFailure: true });
    expect(onAuthFailure).not.toHaveBeenCalled();
  });
});

describe('apiFetch only calls this site', () => {
  it.each(['https://evil.example/api/apple/products', '//evil.example/api/products', '/api\\..\\x', 'api/products', '/other/path', '/apix/products'])(
    'refuses %s without asking for a token',
    async (input) => {
      const { apiFetch, sent, keys } = setup([]);
      await expect(apiFetch(input)).rejects.toThrow(TypeError);
      expect(sent).toHaveLength(0);
      expect(keys.calls).toHaveLength(0);
    }
  );
});

describe('apiFetch without a usable key', () => {
  it('answers 401 NOT_CONNECTED without calling the server, and prompts to connect', async () => {
    const { apiFetch, sent, keys, onAuthFailure } = setup([]);
    vi.mocked(keys.getAppleToken).mockRejectedValueOnce(new BrowserKeyError('not_connected', 'No App Store Connect key is stored in this browser. Connect again.'));
    const response = await apiFetch('/api/apple/products');
    expect(response.status).toBe(401);
    expect((await response.json()).code).toBe('NOT_CONNECTED');
    expect(sent).toHaveLength(0);
    expect(onAuthFailure).toHaveBeenCalledWith('apple');
  });

  it("reports a network failure at Google's token endpoint without the Connect prompt", async () => {
    const { apiFetch, keys, sent, onAuthFailure } = setup([]);
    vi.mocked(keys.getGoogleAccessToken).mockRejectedValueOnce(new BrowserKeyError('network', 'Could not reach Google.'));
    const response = await apiFetch('/api/products');
    expect(response.status).toBe(503);
    expect(sent).toHaveLength(0);
    expect(onAuthFailure).not.toHaveBeenCalled();
  });
});
