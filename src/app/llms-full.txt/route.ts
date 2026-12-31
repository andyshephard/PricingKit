import { getSiteUrl } from '@/config/site';
import { llmsFullTxt } from '@/lib/docs/llms';
import { textResponse } from '@/lib/docs/markdown-response';

// Built once at build time, like the docs pages
export const dynamic = 'force-static';

export function GET() {
  return textResponse(llmsFullTxt(getSiteUrl().origin), 'text/plain');
}
