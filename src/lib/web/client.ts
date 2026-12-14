// Browser wiring: the one BrowserKeys instance, saved preferences, and the
// apiFetch every page and hook uses for /api calls.

import { BrowserKeys, type KeyPlatform } from '@/lib/browser-keys';
import { useAuthStore } from '@/store/auth-store';
import { createApiFetch, type ApiFetch, type ApiFetchDeps, type ApiFetchInit, type TokenProvider } from './api-fetch';
import type { ConnectDeps } from './connect';
import { connectKeyChannel, openKeyChannel } from './key-channel';

let keys: BrowserKeys | null = null;

/** Another tab forgot a key or signed out: this tab follows */
function otherTabSignedOut(platform: KeyPlatform | 'all'): void {
  const store = useAuthStore.getState();
  if (platform === 'all') store.signOut();
  else if (platform === 'apple') store.clearAppleAuth();
  else store.clearGoogleAuth();
  if (typeof window === 'undefined') return;
  const path = window.location.pathname;
  const inApp = path.startsWith('/dashboard') || path.startsWith('/setup/apple');
  const { isAppleAuthenticated, isGoogleAuthenticated } = useAuthStore.getState();
  if (!inApp) return;
  // A full page load on purpose: it also drops this tab's cached store data (React Query)
  // eslint-disable-next-line @next/next/no-location-assign-relative-destination
  if (!isAppleAuthenticated && !isGoogleAuthenticated) window.location.assign('/setup');
  // eslint-disable-next-line @next/next/no-location-assign-relative-destination
  else if (platform !== 'all' && path.startsWith(`/dashboard/${platform}`)) window.location.assign('/dashboard');
}

/**
 * The browser's store keys (IndexedDB). One instance per page, so tokens are
 * shared; other tabs hear about saves and forgets (key-channel.ts).
 */
export function browserKeys(): BrowserKeys {
  if (!keys) {
    const onChange = connectKeyChannel(openKeyChannel(), {
      dropCached: (platform) => keys?.dropCached(platform),
      signedOut: otherTabSignedOut,
    });
    keys = new BrowserKeys({ onChange });
  }
  return keys;
}

// ---------------------------------------------------------------------------
// Earlier versions let users save their own Open Exchange Rates key in
// localStorage. Users no longer bring a key (rates come from the server's
// daily snapshot), so a saved one is deleted when this module loads.
// Storage can be unavailable (private windows, blocked site data): guarded.

export const LEGACY_OER_KEY_STORAGE = 'pricingkit.oerKey';

/** Delete a user Open Exchange Rates key saved by an earlier version */
export function forgetLegacyOerKey(): void {
  try {
    window.localStorage.removeItem(LEGACY_OER_KEY_STORAGE);
  } catch {
    // no storage: nothing saved
  }
}

if (typeof window !== 'undefined') forgetLegacyOerKey();

// ---------------------------------------------------------------------------

/** Fired when a store keeps refusing this browser's token, or no key is stored; the dialog in Providers listens */
export const AUTH_ERROR_EVENT = 'auth:unauthorized';

function onAuthFailure(platform: KeyPlatform): void {
  if (typeof window === 'undefined') return;
  window.dispatchEvent(new CustomEvent(AUTH_ERROR_EVENT, { detail: { platform } }));
}

const baseDeps: Omit<ApiFetchDeps, 'keys'> = {
  fetch: (input, init) => fetch(input, init),
  activeApp: (platform) => {
    const state = useAuthStore.getState();
    return platform === 'apple' ? state.bundleId : state.packageName;
  },
  activePlatform: () => useAuthStore.getState().platform,
  onAuthFailure,
};

const fetchWithKeys = createApiFetch({ ...baseDeps, keys: browserKeys });

/** An apiFetch signing with other keys (a staged key being proved); never opens the Connect prompt */
export function apiFetchWith(keys: TokenProvider): ApiFetch {
  return createApiFetch({ ...baseDeps, keys: () => keys, onAuthFailure: () => {} });
}

/** What the connect flow needs: the real key store, and apiFetch for a staged key */
export function connectDeps(): ConnectDeps {
  return { keys: browserKeys(), apiFetchWith };
}

/** fetch() for this app's /api routes, with the headers each route needs (see api-fetch.ts) */
export function apiFetch(input: string, init?: ApiFetchInit): Promise<Response> {
  return fetchWithKeys(input, init);
}

/**
 * Sign out on this browser: delete both stored keys and their tokens. Throws
 * if the keys could not be deleted (they are still stored); callers must say so.
 */
export async function forgetAllKeys(): Promise<void> {
  await browserKeys().forgetAll();
}
