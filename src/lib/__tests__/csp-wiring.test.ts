import { afterEach, describe, expect, it, vi } from 'vitest';
import { config } from 'zod';

// The rules these pin live outside src/lib: next.config.ts applies the headers and
// src/instrumentation-client.ts turns off zod's `new Function` probe (CLAUDE.md, SECURITY.md).

vi.mock('@opennextjs/cloudflare', () => ({ initOpenNextCloudflareForDev: () => {} }));

async function loadNextConfig() {
  vi.resetModules();
  const mod = await import('../../../next.config');
  return mod.default;
}

async function cspPerRoute(): Promise<Array<{ source: string; csp: string | undefined }>> {
  const nextConfig = await loadNextConfig();
  const rules = await nextConfig.headers!();
  return rules.map((rule) => ({
    source: rule.source,
    csp: rule.headers.find((h) => h.key === 'Content-Security-Policy')?.value,
  }));
}

describe('next.config.ts security headers', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("applies the CSP to every route, without 'unsafe-eval', in production", async () => {
    vi.stubEnv('NODE_ENV', 'production');
    const routes = await cspPerRoute();
    expect(routes.map((r) => r.source)).toContain('/(.*)');
    for (const { csp } of routes) {
      expect(csp).toBeDefined();
      expect(csp).not.toContain('unsafe-eval');
      expect(csp).toContain("base-uri 'none'");
    }
  });

  it("has no 'unsafe-eval' under test or any NODE_ENV other than development", async () => {
    vi.stubEnv('NODE_ENV', 'test');
    for (const { csp } of await cspPerRoute()) expect(csp).not.toContain('unsafe-eval');
  });

  it("allows 'unsafe-eval' only under next dev", async () => {
    vi.stubEnv('NODE_ENV', 'development');
    const routes = await cspPerRoute();
    expect(routes.some((r) => r.csp?.includes("'unsafe-eval'"))).toBe(true);
  });
});

describe('src/instrumentation-client.ts', () => {
  afterEach(() => {
    config({ jitless: false });
  });

  it("runs zod jitless, so its `new Function` probe never trips the CSP", async () => {
    config({ jitless: false });
    vi.resetModules();
    await import('../../instrumentation-client');
    expect(config().jitless).toBe(true);
  });
});
