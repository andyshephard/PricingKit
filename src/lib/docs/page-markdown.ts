// The /docs pages as Markdown, for agents and other tools that read text: the
// same DocPage objects the HTML pages render, walked element by element. Only
// the elements the docs use are known; anything else throws, so a new
// component in a page fails the docs tests instead of vanishing from the
// Markdown copy.

import { Fragment, isValidElement, type ReactElement, type ReactNode } from 'react';
import Link from 'next/link';
import { Callout, CodeBlock, DocLink, DocTable } from '@/components/docs/doc-blocks';
import type { DocPage } from '@/content/docs/types';

/** Where the Markdown copy of a docs page is served: /docs.md, /docs/<slug>.md */
export function docMarkdownPath(slug: string): string {
  return slug ? `/docs/${slug}.md` : '/docs.md';
}

interface Context {
  /** The site's origin, for absolute links (the copy is read outside the site) */
  origin: string;
}

type Props = Record<string, unknown> & { children?: ReactNode };

const INLINE_TAGS = new Set(['code', 'strong', 'em', 'a', 'br']);

/** Backslash-escapes the characters Markdown would read as formatting */
function escapeText(text: string): string {
  return text.replace(/[\\`*_[\]<>]/g, (c) => `\\${c}`);
}

function codeSpan(text: string): string {
  const longest = Math.max(0, ...(text.match(/`+/g) ?? []).map((run) => run.length));
  const fence = '`'.repeat(longest + 1);
  const pad = text.startsWith('`') || text.endsWith('`') ? ' ' : '';
  return `${fence}${pad}${text}${pad}${fence}`;
}

/** The plain text of a node (code spans and code blocks hold text only) */
function plainText(node: ReactNode): string {
  if (node === null || node === undefined || typeof node === 'boolean') return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(plainText).join('');
  if (isValidElement<Props>(node)) return plainText(node.props.children);
  throw new Error('docs markdown: unsupported node');
}

function absoluteHref(href: string, ctx: Context): string {
  if (href.startsWith('#') || /^(https?:|mailto:)/.test(href)) return href;
  if (href.startsWith('/')) return `${ctx.origin}${href}`;
  throw new Error(`docs markdown: unsupported link ${href}`);
}

/** DocLink's `to` ("plans", "plans#anchor", "#anchor", "") as a link to the Markdown copy */
function docLinkHref(to: string, ctx: Context): string {
  if (to.startsWith('#')) return to;
  const [slug, anchor] = to.split('#', 2);
  return `${ctx.origin}${docMarkdownPath(slug)}${anchor ? `#${anchor}` : ''}`;
}

function isBlockElement(node: ReactNode): boolean {
  if (!isValidElement(node)) return false;
  if (node.type === Fragment) return childrenArray((node.props as Props).children).some(isBlockElement);
  if (typeof node.type === 'string') return !INLINE_TAGS.has(node.type);
  return node.type !== DocLink && node.type !== Link;
}

function childrenArray(children: ReactNode): ReactNode[] {
  if (children === null || children === undefined || typeof children === 'boolean') return [];
  return Array.isArray(children) ? children.flat(Infinity as 1) : [children];
}

/** Inline content as one line of Markdown */
function inline(node: ReactNode, ctx: Context): string {
  if (node === null || node === undefined || typeof node === 'boolean') return '';
  if (typeof node === 'string' || typeof node === 'number') return escapeText(String(node));
  if (Array.isArray(node)) return node.map((n) => inline(n, ctx)).join('');
  if (!isValidElement<Props>(node)) throw new Error('docs markdown: unsupported node');
  const { type, props } = node as ReactElement<Props>;
  if (type === Fragment) return inline(props.children, ctx);
  if (type === DocLink) return `[${inline(props.children, ctx)}](${docLinkHref(String(props.to), ctx)})`;
  if (type === Link || type === 'a') return `[${inline(props.children, ctx)}](${absoluteHref(String(props.href), ctx)})`;
  switch (type) {
    case 'code':
      return codeSpan(plainText(props.children));
    case 'strong':
      return `**${inline(props.children, ctx)}**`;
    case 'em':
      return `*${inline(props.children, ctx)}*`;
    case 'br':
      return '  \n';
  }
  // A block element where text was expected (a table cell holding a list): flatten it
  return blocks(node, ctx).join(' ').replace(/\n+/g, ' ');
}

function indent(text: string, prefix: string, first: string): string {
  return text
    .split('\n')
    .map((line, i) => (i === 0 ? first : line ? prefix : '') + line)
    .join('\n');
}

function list(items: ReactNode, ordered: boolean, ctx: Context): string {
  return childrenArray(items)
    .filter((item) => item !== null && item !== undefined && typeof item !== 'boolean')
    .map((item, i) => {
      if (!isValidElement<Props>(item) || item.type !== 'li') throw new Error('docs markdown: a list holds only <li>');
      const marker = ordered ? `${i + 1}. ` : '- ';
      return indent(blocks(item.props.children, ctx).join('\n\n'), ' '.repeat(marker.length), marker);
    })
    .join('\n');
}

function tableCell(node: ReactNode, ctx: Context): string {
  return inline(node, ctx).replace(/\s*\n\s*/g, ' ').replace(/\|/g, '\\|').trim();
}

/** Block content as Markdown blocks (paragraphs, lists, code blocks, ...) */
function blocks(node: ReactNode, ctx: Context): string[] {
  const out: string[] = [];
  let run: ReactNode[] = [];
  const flush = () => {
    const text = inline(run, ctx).trim();
    if (text) out.push(text);
    run = [];
  };
  for (const child of childrenArray(node)) {
    if (!isBlockElement(child)) {
      run.push(child);
      continue;
    }
    flush();
    out.push(...block(child as ReactElement<Props>, ctx));
  }
  flush();
  return out;
}

function block(element: ReactElement<Props>, ctx: Context): string[] {
  const { type, props } = element;
  if (type === Fragment) return blocks(props.children, ctx);
  if (type === CodeBlock) {
    const code = String(props.code).replace(/\n$/, '');
    const longest = Math.max(2, ...(code.match(/`{3,}/g) ?? []).map((run) => run.length));
    const fence = '`'.repeat(longest + 1);
    const label = [props.example ? 'Example' : null, props.title ? String(props.title) : null].filter(Boolean).join(': ');
    return [...(label ? [`*${escapeText(label)}*`] : []), `${fence}${props.lang ? String(props.lang) : ''}\n${code}\n${fence}`];
  }
  if (type === Callout) {
    const label = props.tone === 'warn' ? 'Warning:' : 'Note:';
    const title = props.title ? ` ${escapeText(String(props.title))}` : '';
    const body = blocks(props.children, ctx);
    const first = `**${label}${title}**${body.length ? ` ${body[0]}` : ''}`;
    return [[first, ...body.slice(1)].join('\n\n').split('\n').map((line) => (line ? `> ${line}` : '>')).join('\n')];
  }
  if (type === DocTable) {
    const head = (props.head as ReactNode[]).map((h) => tableCell(h, ctx));
    const rows = (props.rows as ReactNode[][]).map((row) => `| ${row.map((cell) => tableCell(cell, ctx)).join(' | ')} |`);
    return [[`| ${head.join(' | ')} |`, `| ${head.map(() => '---').join(' | ')} |`, ...rows].join('\n')];
  }
  switch (type) {
    case 'p': {
      const text = inline(props.children, ctx).trim();
      return text ? [text] : [];
    }
    case 'ul':
      return [list(props.children, false, ctx)];
    case 'ol':
      return [list(props.children, true, ctx)];
  }
  throw new Error(`docs markdown: unsupported element ${typeof type === 'string' ? `<${type}>` : 'component'}`);
}

/** One docs page as a Markdown document */
export function docPageMarkdown(page: DocPage, options: Context): string {
  const parts = [`# ${escapeText(page.title)}`, `> ${escapeText(page.description)}`];
  if (page.intro) parts.push(...blocks(page.intro, options));
  for (const section of page.sections) {
    parts.push(`${section.level === 3 ? '###' : '##'} ${escapeText(section.title)}`);
    parts.push(...blocks(section.body, options));
  }
  return `${parts.join('\n\n')}\n`;
}
