import type { NextConfig } from "next";
import { initOpenNextCloudflareForDev } from "@opennextjs/cloudflare";
import { securityHeaders } from "./src/lib/security-headers";

initOpenNextCloudflareForDev();

const nextConfig: NextConfig = {
  // `next dev` would otherwise write an AGENTS.md into the repo when it detects a coding agent
  agentRules: false,
  turbopack: {
    rules: {
      // The docs render CHANGELOG.md at build time: Markdown imports are plain strings
      '*.md': { type: 'text' },
    },
  },
  async rewrites() {
    return [
      // Markdown copies of the docs pages, for agents (src/app/docs-md, src/lib/docs/llms.ts)
      { source: '/docs.md', destination: '/docs-md/index' },
      { source: '/docs/:slug.md', destination: '/docs-md/:slug' },
    ];
  },
  async headers() {
    return [
      {
        source: '/(.*)',
        // 'unsafe-eval' in the CSP only under `next dev` (React's dev tooling needs it)
        headers: securityHeaders(process.env.NODE_ENV === 'development'),
      },
    ];
  },
};

export default nextConfig;
