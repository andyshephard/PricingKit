/** A Markdown / plain-text response for the agent-readable docs; `canonical` names the HTML page */
export function textResponse(body: string, type: 'text/markdown' | 'text/plain', canonical?: string): Response {
  const headers: Record<string, string> = { 'Content-Type': `${type}; charset=utf-8` };
  if (canonical) headers.Link = `<${canonical}>; rel="canonical"`;
  return new Response(body, { headers });
}
