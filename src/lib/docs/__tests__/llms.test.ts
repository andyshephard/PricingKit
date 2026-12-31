// The agent-readable docs: every page's Markdown copy, /llms.txt and /llms-full.txt
import { describe, it, expect } from 'vitest';
import { createElement } from 'react';
import { DOC_PAGES } from '@/content/docs';
import { CodeBlock } from '@/components/docs/doc-blocks';
import { docMarkdown, llmsFullTxt, llmsTxt } from '../llms';
import { docMarkdownPath, docPageMarkdown } from '../page-markdown';
import changelogSource from '../../../../CHANGELOG.md';

const ORIGIN = 'https://pricing.example.com';
const MD_LINK = /\]\((https:\/\/pricing\.example\.com\/docs(?:\/([a-z0-9-]+))?\.md)(#[a-z0-9-]+)?\)/g;

/** Every CodeBlock's code in a React tree */
function codeBlocks(node: unknown, out: string[] = []): string[] {
  if (Array.isArray(node)) node.forEach((n) => codeBlocks(n, out));
  else if (node && typeof node === 'object' && 'props' in node) {
    const el = node as { type: unknown; props: Record<string, unknown> };
    if (el.type === CodeBlock) out.push(String(el.props.code));
    for (const value of Object.values(el.props)) codeBlocks(value, out);
  }
  return out;
}

describe('docs pages as Markdown', () => {
  for (const page of DOC_PAGES.filter((p) => p.slug !== 'changelog')) {
    it(`renders ${page.slug || '/docs'} with its title, headings and code`, () => {
      const md = docMarkdown(page.slug, ORIGIN)!;
      expect(md.startsWith(`# ${page.title.replace(/[\\`*_[\]<>]/g, '\\$&')}\n`)).toBe(true);
      expect(md.split('\n').filter((l) => /^#{2,3} /.test(l))).toHaveLength(page.sections.length);
      for (const code of codeBlocks([page.intro, ...page.sections.map((s) => s.body)])) expect(md).toContain(code.replace(/\n$/, ''));
      expect(md).not.toContain('[object Object]');
      expect(md).not.toMatch(/\]\(\/(?!\/)/); // links are absolute
    });
  }

  it('links docs pages to Markdown copies that exist', () => {
    const slugs = new Set(DOC_PAGES.map((p) => p.slug));
    let links = 0;
    for (const page of DOC_PAGES.filter((p) => p.slug !== 'changelog')) {
      for (const m of docMarkdown(page.slug, ORIGIN)!.matchAll(MD_LINK)) {
        links++;
        expect(slugs.has(m[2] ?? '')).toBe(true);
      }
    }
    expect(links).toBeGreaterThan(20);
  });

  it('serves the changelog as CHANGELOG.md itself, and nothing for an unknown page', () => {
    expect(docMarkdown('changelog', ORIGIN)).toBe(changelogSource);
    expect(docMarkdown('no-such-page', ORIGIN)).toBeUndefined();
  });

  it('shows the MCP setup for each client, with --root and never a bare npx', () => {
    const md = docMarkdown('agents', ORIGIN)!;
    for (const heading of ['### Claude Code', '### Claude Desktop', '### Codex', '### ChatGPT and other web apps']) expect(md).toContain(heading);
    expect(md).toContain('pricingkit.mjs mcp --root /path/to/your/pricing-files');
    expect(md).not.toContain('"cwd"');
  });

  it('escapes Markdown in text, fences code and refuses elements it does not know', () => {
    const page = (body: unknown) => ({ slug: 'x', title: 'T', description: 'D', sections: [{ id: 's', title: 'S', body: body as never }] });
    const md = docPageMarkdown(
      page([createElement('p', { key: 1 }, 'a_b *c* [d]'), createElement(CodeBlock, { key: 2, code: 'x ``` y', lang: 'bash', example: true })]),
      { origin: ORIGIN }
    );
    expect(md).toContain('a\\_b \\*c\\* \\[d\\]');
    expect(md).toContain('*Example*\n\n````bash\nx ``` y\n````');
    expect(() => docPageMarkdown(page(createElement('details', null, 'x')), { origin: ORIGIN })).toThrow('unsupported element <details>');
  });
});

describe('llms.txt', () => {
  it('links every docs page, CLI and MCP setup first', () => {
    const txt = llmsTxt(ORIGIN);
    for (const page of DOC_PAGES) expect(txt).toContain(`](${ORIGIN}${docMarkdownPath(page.slug)})`);
    expect(txt.indexOf('/docs/cli-install.md')).toBeLessThan(txt.indexOf('/docs/plans.md'));
    expect(txt.indexOf('/docs/agents.md')).toBeLessThan(txt.indexOf('/docs/plans.md'));
    expect(txt.match(/\/docs\/agents\.md\)/g)).toHaveLength(1);
    expect(txt).toContain(`${ORIGIN}/llms-full.txt`);
  });

  it('puts every page but the changelog in llms-full.txt', () => {
    const full = llmsFullTxt(ORIGIN);
    for (const page of DOC_PAGES.filter((p) => p.slug !== 'changelog')) expect(full).toContain(`Source: ${ORIGIN}${docMarkdownPath(page.slug)}`);
    expect(full).not.toContain('/docs/changelog.md');
  });
});
