// Text for agents and other tools that read the docs: /llms.txt (an index, per
// the llms.txt convention), /llms-full.txt (every page in one file) and each
// page's Markdown copy at /docs/<slug>.md. All built from the same DocPage
// objects as the HTML docs, at build time.

import { DOC_GROUPS, DOC_PAGES } from '@/content/docs';
import { SITE_DESCRIPTION, SITE_NAME } from '@/config/site';
import changelogSource from '../../../CHANGELOG.md';
import { docMarkdownPath, docPageMarkdown } from './page-markdown';

/** The Markdown copy of one docs page; the changelog is CHANGELOG.md as it is */
export function docMarkdown(slug: string, origin: string): string | undefined {
  if (slug === 'changelog') return changelogSource;
  const page = DOC_PAGES.find((p) => p.slug === slug);
  return page ? docPageMarkdown(page, { origin }) : undefined;
}

const START_HERE = ['cli-install', 'agents'];

/** /llms.txt: what PricingKit is and a link to every docs page's Markdown copy */
export function llmsTxt(origin: string): string {
  const link = (slug: string) => {
    const page = DOC_PAGES.find((p) => p.slug === slug)!;
    return `- [${page.title}](${origin}${docMarkdownPath(slug)}): ${page.description}`;
  };
  const lines = [
    `# ${SITE_NAME}`,
    '',
    `> ${SITE_DESCRIPTION}`,
    '',
    'PricingKit is a web app, a command line tool (`pricingkit`) and an MCP server (`pricingkit mcp`). The CLI and the MCP server run from a clone of the GitHub repository with Node 22, with store credentials in environment variables. They are not published to npm: never run `npx pricingkit` outside the clone. Agents can read prices and make plans; only a person applies a plan, with `pricingkit apply` at a terminal.',
    '',
    `Every page below is Markdown. All of them in one file: ${origin}/llms-full.txt`,
    '',
    '## Start here: command line and MCP setup',
    '',
    ...START_HERE.map(link),
  ];
  for (const group of DOC_GROUPS) {
    const pages = group.pages.filter((p) => !START_HERE.includes(p.slug) && p.slug !== 'changelog');
    if (pages.length === 0) continue;
    lines.push('', `## ${group.title}`, '', ...pages.map((p) => link(p.slug)));
  }
  lines.push('', '## Optional', '', link('changelog'));
  return `${lines.join('\n')}\n`;
}

/** /llms-full.txt: every docs page except the changelog, in sidebar order */
export function llmsFullTxt(origin: string): string {
  const pages = DOC_PAGES.filter((p) => p.slug !== 'changelog').map((p) => {
    const source = `Source: ${origin}${docMarkdownPath(p.slug)}`;
    return `${docPageMarkdown(p, { origin }).trimEnd()}\n\n${source}\n`;
  });
  return `${[`# ${SITE_NAME} documentation\n\n> ${SITE_DESCRIPTION}\n`, ...pages].join('\n---\n\n')}`;
}
