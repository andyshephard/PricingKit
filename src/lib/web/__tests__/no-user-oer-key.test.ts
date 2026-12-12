// Users no longer bring their own Open Exchange Rates key: rates come from the
// server (daily KV snapshot on Workers, the operator key on Node). Nothing in
// web or route code may read, send or test such a key again, and a key saved
// by an earlier version is deleted from localStorage.
import { describe, it, expect, vi, afterEach } from 'vitest';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(__dirname, '../../../..');
const WEB_DIRS = ['src/app', 'src/components', 'src/hooks', 'src/store', 'src/lib/web', 'src/lib/browser-keys', 'src/middleware', 'src/lib/security-headers.ts'];
/** The only allowed mention: the legacy localStorage name, so it can be deleted */
const ALLOWED = new Set(['src/lib/web/client.ts']);

function sourceFiles(entry: string): string[] {
  const full = path.join(ROOT, entry);
  if (statSync(full).isFile()) return [entry];
  return readdirSync(full, { withFileTypes: true }).flatMap((d) => {
    const rel = path.join(entry, d.name);
    if (d.isDirectory()) return d.name === '__tests__' ? [] : sourceFiles(rel);
    return /\.(ts|tsx)$/.test(d.name) ? [rel] : [];
  });
}

describe("no user Open Exchange Rates key in web code", () => {
  it('nothing outside the legacy clean-up mentions X-PK-OER-Key, a saved OER key or openexchangerates.org', () => {
    const offenders = WEB_DIRS.flatMap(sourceFiles)
      .filter((file) => !ALLOWED.has(file))
      .filter((file) => /x-pk-oer-key|oerkey|oer_key|openexchangerates\.org|readUserOerKey/i.test(readFileSync(path.join(ROOT, file), 'utf8')));
    expect(offenders).toEqual([]);
  });

  it('src/lib/web/client.ts only deletes the legacy key', () => {
    const text = readFileSync(path.join(ROOT, 'src/lib/web/client.ts'), 'utf8');
    expect(text).not.toMatch(/getItem\(LEGACY_OER_KEY_STORAGE|setItem\(LEGACY_OER_KEY_STORAGE|x-pk-oer-key/i);
  });
});

describe('forgetLegacyOerKey', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.resetModules();
  });

  it('deletes a key saved by an earlier version when the module loads, and survives missing storage', async () => {
    const removeItem = vi.fn();
    vi.stubGlobal('window', { localStorage: { removeItem }, addEventListener: () => {}, dispatchEvent: () => true });
    const { forgetLegacyOerKey, LEGACY_OER_KEY_STORAGE } = await import('../client');
    expect(LEGACY_OER_KEY_STORAGE).toBe('pricingkit.oerKey');
    expect(removeItem).toHaveBeenCalledWith('pricingkit.oerKey');

    vi.stubGlobal('window', {
      get localStorage(): Storage {
        throw new Error('storage blocked');
      },
    });
    expect(() => forgetLegacyOerKey()).not.toThrow();
  });
});
