// The browser's single way to call this app's /api routes.
//
// It adds what each route needs:
// - store routes: X-PK-Apple-Token (a JWT signed in this browser) or
//   X-PK-Google-Token (an access token this browser minted), and X-PK-App
// - /api/ppp and /api/exchange-rates: the user's own Open Exchange Rates key
//   (X-PK-OER-Key) when one is saved, and a store token with it or on
//   ?refresh=true (the server ignores both without one)
//
// Writes, applies, bulk updates and exports ask for a token with most of its
// life left (APPLE_/GOOGLE_APPLY_MIN_VALID_SECONDS). On a 401 it retries
// once with a new token (the refused one is passed as `rejected`). The clock
// offset is taken from the server's Date header only on the server's own
// clock refusals (precheck CLOCK_SKEW / TOKEN_EXPIRED), or from a second
// TOKEN_TOO_SHORT on a token just signed with minValidSeconds (a slow clock,
// then signed once more); BrowserKeys refuses to sign with a correction over
// 10 minutes (LOCAL_CLOCK, not the Connect prompt). A fresh 20-minute token
// is TOKEN_TOO_SHORT only when the clock is over about 10 minutes slow, so
// that path nearly always ends in LOCAL_CLOCK; the extra signing only helps
// in the sub-second sliver Date's rounding leaves. A write is retried only
// when the 401 carries the server's precheck marker (X-PK-Auth-Stage:
// precheck), which only src/middleware/auth.ts sets, before anything was
// sent to a store. If that fails too, onAuthFailure runs (the Connect prompt).
//
// It only calls this origin's /api/ paths: anything else is refused, so a
// token can never be attached to a request for another host.
//
// Tokens are never logged or kept anywhere but the BrowserKeys slots.

import { APPLE_APPLY_MIN_VALID_SECONDS, BrowserKeyError, GOOGLE_APPLY_MIN_VALID_SECONDS, type KeyPlatform, type TokenOptions } from '@/lib/browser-keys';

export const APPLE_TOKEN_HEADER = 'X-PK-Apple-Token';
export const GOOGLE_TOKEN_HEADER = 'X-PK-Google-Token';
export const APP_HEADER = 'X-PK-App';
export const OER_KEY_HEADER = 'X-PK-OER-Key';

/** The parts of BrowserKeys apiFetch uses */
export interface TokenProvider {
  getAppleToken(options?: TokenOptions): Promise<string>;
  getGoogleAccessToken(options?: TokenOptions): Promise<string>;
  setClockOffsetMs(ms: number): void;
  getClockOffsetMs(): number;
}

export interface ApiFetchDeps {
  keys: () => TokenProvider;
  fetch: (input: string, init: RequestInit) => Promise<Response>;
  /** The selected app for a platform (bundle ID or package name), or null */
  activeApp: (platform: KeyPlatform) => string | null;
  /** The store the dashboard is showing, for public routes that take an optional token */
  activePlatform: () => KeyPlatform | null;
  /** The user's own Open Exchange Rates app ID, or null */
  oerKey: () => string | null;
  /** The store refused this browser's token twice, or no key is stored: prompt to connect */
  onAuthFailure: (platform: KeyPlatform) => void;
  now?: () => number;
}

export interface ApiFetchInit extends RequestInit {
  /** Overrides the route's store (e.g. the connect check for a package not yet selected) */
  platform?: KeyPlatform;
  /** Overrides X-PK-App; null sends none */
  app?: string | null;
  /** Ask for a token that outlives a long request (defaults: writes and exports) */
  long?: boolean;
  /** Don't call onAuthFailure on a persistent 401 (the connect flow shows its own message) */
  quietAuthFailure?: boolean;
}

interface RoutePlan {
  platform: KeyPlatform | null;
  /** The route takes X-PK-App */
  needsApp: boolean;
  /** /api/ppp, /api/exchange-rates: no store, optional extras */
  publicData: boolean;
}

const GOOGLE_PREFIXES = ['/api/products', '/api/subscriptions', '/api/bulk', '/api/region-currencies'];
/** Routes that take a store token but no app */
const NO_APP = new Set(['/api/apple/apps', '/api/apple/active-app', '/api/apple/auth', '/api/active-app']);

function under(path: string, prefix: string): boolean {
  return path === prefix || path.startsWith(`${prefix}/`);
}

/** Which store (if any) an /api path belongs to */
export function planRoute(url: URL): RoutePlan {
  const path = url.pathname;
  if (under(path, '/api/ppp') || under(path, '/api/exchange-rates')) return { platform: null, needsApp: false, publicData: true };
  if (under(path, '/api/apple')) return { platform: 'apple', needsApp: !NO_APP.has(path), publicData: false };
  if (path === '/api/auth') return { platform: 'google', needsApp: true, publicData: false };
  if (path === '/api/active-app') return { platform: 'google', needsApp: false, publicData: false };
  if (GOOGLE_PREFIXES.some((p) => under(path, p))) return { platform: 'google', needsApp: true, publicData: false };
  if (path === '/api/export') {
    const platform = url.searchParams.get('platform');
    return { platform: platform === 'apple' || platform === 'google' ? platform : null, needsApp: true, publicData: false };
  }
  return { platform: null, needsApp: false, publicData: false };
}

/** Set on 401s from the server's own auth check (src/middleware/auth.ts): nothing reached a store */
const AUTH_STAGE_HEADER = 'x-pk-auth-stage';
const PRECHECK_STAGE = 'precheck';
/** Correct the clock only when it is clearly off (Date has 1-second resolution, plus latency) */
const CLOCK_SKEW_THRESHOLD_MS = 30_000;
const WRITE_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

function jsonResponse(status: number, body: Record<string, unknown>): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

const STORE: Record<KeyPlatform, string> = { apple: 'App Store Connect', google: 'Google Play' };

/** A Response for a token this browser couldn't make, so callers' usual error paths apply */
function tokenFailure(platform: KeyPlatform, error: unknown): { response: Response; auth: boolean } {
  if (error instanceof BrowserKeyError) {
    if (error.code === 'not_connected' || error.code === 'token_rejected' || error.code === 'invalid_key') {
      return { response: jsonResponse(401, { error: error.message, code: 'NOT_CONNECTED' }), auth: true };
    }
    if (error.code === 'storage') {
      return { response: jsonResponse(401, { error: error.message, code: 'KEY_STORAGE' }), auth: true };
    }
    if (error.code === 'clock') {
      // Not a key problem: the message asks the person to fix their clock
      return { response: jsonResponse(400, { error: error.message, code: 'LOCAL_CLOCK' }), auth: false };
    }
    return { response: jsonResponse(503, { error: error.message, code: 'TOKEN_NETWORK' }), auth: false };
  }
  return { response: jsonResponse(500, { error: `Could not make a ${STORE[platform]} token in this browser.` }), auth: false };
}

/** Only same-origin /api/ paths: never a full URL, a protocol-relative one, or a path elsewhere */
export function isApiPath(input: string): boolean {
  return typeof input === 'string' && input.startsWith('/api/') && !input.startsWith('//') && !input.includes('\\');
}

async function errorCode(response: Response): Promise<string | undefined> {
  try {
    const body = (await response.clone().json()) as { code?: unknown };
    return typeof body?.code === 'string' ? body.code : undefined;
  } catch {
    return undefined;
  }
}

export function createApiFetch(deps: ApiFetchDeps) {
  const now = deps.now ?? Date.now;

  async function token(platform: KeyPlatform, options: TokenOptions): Promise<string> {
    const keys = deps.keys();
    return platform === 'apple' ? keys.getAppleToken(options) : keys.getGoogleAccessToken(options);
  }

  function minValid(platform: KeyPlatform): number {
    return platform === 'apple' ? APPLE_APPLY_MIN_VALID_SECONDS : GOOGLE_APPLY_MIN_VALID_SECONDS;
  }

  /**
   * Server time minus local time, from the Date header of the server's own
   * clock refusal (precheck CLOCK_SKEW or TOKEN_EXPIRED) only: never from any
   * other 401. Date is whole seconds and stamped before the response travels,
   * so the offset can only come out slightly low: tokens are never dated
   * ahead of the server's clock by it.
   *
   * `slowClock` also accepts a precheck TOKEN_TOO_SHORT, but only for a token
   * just signed with minValidSeconds (the retry), and only when Date shows the
   * server ahead of the corrected local clock: a fresh 20-minute token the
   * server finds under 10 minutes left means this clock is slow.
   * Returns whether an offset was adopted.
   */
  function syncClock(response: Response, code: string | undefined, slowClock = false): boolean {
    if (response.headers.get(AUTH_STAGE_HEADER) !== PRECHECK_STAGE) return false;
    const tooShort = slowClock && code === 'TOKEN_TOO_SHORT';
    if (code !== 'CLOCK_SKEW' && code !== 'TOKEN_EXPIRED' && !tooShort) return false;
    const date = response.headers.get('date');
    if (!date) return false;
    const server = Date.parse(date);
    if (!Number.isFinite(server)) return false;
    const offset = server - now();
    const keys = deps.keys();
    // The offset is applied to the local clock, so compare against the current correction
    const change = offset - keys.getClockOffsetMs();
    if (tooShort ? change <= CLOCK_SKEW_THRESHOLD_MS : Math.abs(change) <= CLOCK_SKEW_THRESHOLD_MS) return false;
    keys.setClockOffsetMs(offset);
    return true;
  }

  return async function apiFetch(input: string, init: ApiFetchInit = {}): Promise<Response> {
    const { platform: platformOverride, app: appOverride, long: longOverride, quietAuthFailure, ...requestInit } = init;
    if (!isApiPath(input)) throw new TypeError('apiFetch only calls this site\'s /api/ routes');
    const url = new URL(input, 'http://localhost');
    if (url.host !== 'localhost') throw new TypeError('apiFetch only calls this site\'s /api/ routes');
    const plan = planRoute(url);
    const method = (requestInit.method ?? 'GET').toUpperCase();
    const headers = new Headers(requestInit.headers);

    if (plan.publicData) {
      const oer = deps.oerKey();
      if (oer) headers.set(OER_KEY_HEADER, oer);
      // The server honours a refresh, and the user's own key, only alongside a
      // store token (a speed bump against anonymous use); best effort
      const wantsToken = Boolean(oer) || url.searchParams.get('refresh') === 'true';
      const tokenPlatform = wantsToken ? deps.activePlatform() : null;
      if (tokenPlatform) {
        try {
          headers.set(tokenPlatform === 'apple' ? APPLE_TOKEN_HEADER : GOOGLE_TOKEN_HEADER, await token(tokenPlatform, {}));
        } catch {
          // no key: the server answers with the operator's data, without a refresh
        }
      }
      return deps.fetch(input, { ...requestInit, headers });
    }

    const platform = platformOverride ?? plan.platform;
    if (!platform) return deps.fetch(input, { ...requestInit, headers });

    const app = appOverride !== undefined ? appOverride : plan.needsApp ? deps.activeApp(platform) : null;
    if (app) headers.set(APP_HEADER, app);
    const long = longOverride ?? (WRITE_METHODS.has(method) || url.pathname === '/api/export');
    const tokenHeader = platform === 'apple' ? APPLE_TOKEN_HEADER : GOOGLE_TOKEN_HEADER;

    const send = async (options: TokenOptions): Promise<{ response: Response; sent?: string }> => {
      let value: string;
      try {
        value = await token(platform, options);
      } catch (error) {
        const failure = tokenFailure(platform, error);
        if (failure.auth && !quietAuthFailure) deps.onAuthFailure(platform);
        return { response: failure.response };
      }
      headers.set(tokenHeader, value);
      return { response: await deps.fetch(input, { ...requestInit, headers }), sent: value };
    };

    const first = await send(long ? { minValidSeconds: minValid(platform) } : {});
    if (first.response.status !== 401 || first.sent === undefined) return first.response;

    const code = await errorCode(first.response);
    syncClock(first.response, code);
    const replayable = !(requestInit.body instanceof ReadableStream);
    const precheck = first.response.headers.get(AUTH_STAGE_HEADER) === PRECHECK_STAGE;
    const safe = !WRITE_METHODS.has(method) || precheck;
    if (!replayable || !safe) {
      if (!quietAuthFailure) deps.onAuthFailure(platform);
      return first.response;
    }

    const retryOptions: TokenOptions =
      code === 'TOKEN_TOO_SHORT'
        ? { rejected: first.sent, minValidSeconds: minValid(platform) }
        : { rejected: first.sent, ...(long ? { minValidSeconds: minValid(platform) } : {}) };
    const second = await send(retryOptions);
    if (second.response.status !== 401 || second.sent === undefined) return second.response;
    // The retry was signed fresh with minValidSeconds: TOKEN_TOO_SHORT again
    // means a slow clock, not a bad key. Sign once more with the corrected
    // clock (BrowserKeys answers LOCAL_CLOCK if it is over 10 minutes off).
    const secondCode = await errorCode(second.response);
    const adopted = syncClock(second.response, secondCode, retryOptions.minValidSeconds !== undefined);
    if (adopted && secondCode === 'TOKEN_TOO_SHORT') {
      const third = await send({ rejected: second.sent, minValidSeconds: minValid(platform) });
      if (third.response.status === 401 && third.sent !== undefined && !quietAuthFailure) deps.onAuthFailure(platform);
      return third.response;
    }
    if (!quietAuthFailure) deps.onAuthFailure(platform);
    return second.response;
  };
}

export type ApiFetch = ReturnType<typeof createApiFetch>;
