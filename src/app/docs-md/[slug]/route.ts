// The Markdown copy of each docs page. Served as /docs.md and /docs/<slug>.md
// (rewrites in next.config.ts); "index" stands for /docs itself.
import { getSiteUrl } from '@/config/site';
import { DOC_PAGES, docHref } from '@/content/docs';
import { docMarkdown } from '@/lib/docs/llms';
import { textResponse } from '@/lib/docs/markdown-response';

export const dynamic = 'force-static';
export const dynamicParams = false;

export function generateStaticParams() {
  return DOC_PAGES.map((p) => ({ slug: p.slug || 'index' }));
}

export async function GET(_request: Request, { params }: { params: Promise<{ slug: string }> }) {
  const { slug: param } = await params;
  const slug = param === 'index' ? '' : param;
  const origin = getSiteUrl().origin;
  const body = docMarkdown(slug, origin);
  if (body === undefined) return new Response('Not found', { status: 404 });
  return textResponse(body, 'text/markdown', `${origin}${docHref(slug)}`);
}
