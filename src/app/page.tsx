import type { Metadata } from 'next';
import Link from 'next/link';
import { SiteHeader, pillPrimary, pillSecondary } from '@/components/site/site-header';
import { SiteFooter } from '@/components/site/site-footer';
import { OpenAppLink } from '@/components/site/open-app-link';
import { ExamplePriceTable } from '@/components/landing/example-price-table';
import { DOC_LINKS, ROUTES, SITE_DESCRIPTION, SUPPORT_URL } from '@/config/site';
import { cn } from '@/lib/utils';

export const metadata: Metadata = {
  title: { absolute: 'PricingKit: regional pricing for the App Store and Google Play' },
  description: SITE_DESCRIPTION,
  alternates: { canonical: '/' },
};

const STEPS = [
  { title: 'Connect', body: 'Sign in with an App Store Connect key or a Google Play service account.' },
  { title: 'Choose a strategy', body: 'Purchasing power, Big Mac, Netflix, direct conversion or your own multipliers.' },
  { title: 'Review the plan', body: 'Every country before and after, snapped to real price points.' },
  { title: 'Apply or undo', body: 'Apply with the plan hash. Resume or undo any run from its log.' },
] as const;

const FEATURES = [
  {
    title: 'Offers on both stores',
    body: 'Introductory, promotional, offer code and win-back offers on the App Store. Phases, eligibility and tags on Google Play. Each one priced per country and kept in step when base prices change.',
  },
  {
    title: 'Nothing changes without you',
    body: "Every change is a plan you review first. Apply needs that plan's hash, stopped runs resume, and any run can be undone.",
  },
  {
    title: 'From the terminal too',
    body: 'The same plans from the command line, with JSON output, CSV import and export, and workspaces that cover several apps.',
  },
  {
    title: 'Your keys stay yours',
    body: "Your key stays in your browser; PricingKit's server only receives short-lived access tokens. Run PricingKit yourself if you prefer.",
  },
] as const;

const ACCESS = [
  {
    title: 'CLI',
    body: 'Export prices, plan changes from a spec or rules file, review the diff, then apply with the plan hash. Covers both stores and several apps at once.',
    command: 'pricingkit plan --spec pricing.yaml',
    href: DOC_LINKS.cliInstall,
    linkText: 'Set up the CLI',
  },
  {
    title: 'MCP server',
    body: 'Let an AI agent read prices and write plans over the Model Context Protocol, in Claude Code, Claude Desktop, Codex or another client that runs local MCP servers. It never applies anything: you review the plan and apply it yourself.',
    command: 'pricingkit mcp --root ./pricing',
    href: DOC_LINKS.agents,
    linkText: 'Set up the MCP server',
  },
] as const;

export default function Home() {
  return (
    <div className="min-h-screen bg-background text-foreground">
      <SiteHeader />

      <main>
        <section className="mx-auto max-w-[1200px] px-4 pt-16 pb-12 text-center sm:px-8 sm:pt-[88px] sm:pb-16">
          <p className="mb-[18px] inline-block rounded-full bg-accent px-3 py-1.5 text-[13px] font-semibold text-accent-foreground">
            Free and open source
          </p>
          <h1 className="mx-auto max-w-[860px] text-[40px] leading-[1.05] font-extrabold tracking-[-0.03em] sm:text-[60px]">
            One price doesn&apos;t fit 175 countries.
          </h1>
          <p className="mx-auto mt-[22px] max-w-[640px] text-[17px] leading-relaxed text-soft sm:text-[19px]">
            PricingKit sets App Store and Google Play prices from what people can actually afford, snaps them to real
            store price points, and keeps your offers in step.
          </p>
          <div className="mt-[34px] flex flex-wrap justify-center gap-3">
            <OpenAppLink className={cn(pillPrimary, 'px-[22px] py-3.5 text-base')} />
            <Link href={ROUTES.docs} className={pillSecondary}>
              Read the docs
            </Link>
          </div>
        </section>

        <section aria-label="Example prices" className="mx-auto max-w-[1040px] px-4 pb-16 sm:px-8 sm:pb-[88px]">
          <ExamplePriceTable />
        </section>

        <section id="how-it-works" aria-labelledby="how-heading" className="scroll-mt-4 border-y bg-header">
          <div className="mx-auto max-w-[1200px] px-4 py-16 sm:px-8 sm:py-[88px]">
            <h2 id="how-heading" className="text-center text-[30px] font-bold tracking-[-0.02em] sm:text-[38px]">
              How it works
            </h2>
            <ol className="mt-12 grid gap-8 sm:grid-cols-2 lg:grid-cols-4 lg:gap-6">
              {STEPS.map((step, i) => (
                <li key={step.title} className="min-w-0">
                  <span
                    aria-hidden="true"
                    className="mb-3.5 flex size-9 items-center justify-center rounded-full bg-accent font-extrabold text-accent-foreground"
                  >
                    {i + 1}
                  </span>
                  <h3 className="mb-2 text-lg font-bold">
                    <span className="sr-only">Step {i + 1}: </span>
                    {step.title}
                  </h3>
                  <p className="text-[15px] leading-relaxed text-soft">{step.body}</p>
                </li>
              ))}
            </ol>
          </div>
        </section>

        <section aria-label="Features" className="mx-auto grid max-w-[1200px] gap-6 px-4 py-16 sm:px-8 sm:py-[88px] md:grid-cols-2">
          {FEATURES.map((f) => (
            <div key={f.title} className="min-w-0 rounded-2xl border bg-card p-6 sm:p-8">
              <h3 className="mb-2.5 text-[22px] font-bold">{f.title}</h3>
              <p className="text-base leading-relaxed text-soft">{f.body}</p>
            </div>
          ))}
        </section>

        <section aria-labelledby="cli-heading" className="border-t">
          <div className="mx-auto max-w-[1200px] px-4 py-16 sm:px-8 sm:py-[88px]">
            <h2 id="cli-heading" className="text-center text-[30px] font-bold tracking-[-0.02em] sm:text-[38px]">
              Command line and agents
            </h2>
            <p className="mx-auto mt-3 max-w-[640px] text-center text-base leading-relaxed text-soft">
              Run PricingKit from a clone of the repository, with your store credentials in environment variables.
            </p>
            <p className="mx-auto mt-2 max-w-[640px] text-center text-sm leading-relaxed text-soft">
              Setting it up with an agent? Point it at{' '}
              <a href="/llms.txt" className="font-semibold text-link underline-offset-4 hover:underline">
                /llms.txt
              </a>
              : every docs page as Markdown.
            </p>
            <div className="mt-12 grid gap-6 md:grid-cols-2">
              {ACCESS.map((a) => (
                <div key={a.title} className="flex min-w-0 flex-col rounded-2xl border bg-card p-6 sm:p-8">
                  <h3 className="mb-2.5 text-[22px] font-bold">{a.title}</h3>
                  <p className="text-base leading-relaxed text-soft">{a.body}</p>
                  <code className="mt-5 block overflow-x-auto rounded-lg bg-muted px-4 py-3 font-mono text-sm">{a.command}</code>
                  <Link
                    href={a.href}
                    className="mt-5 self-start font-semibold text-link underline-offset-4 hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
                  >
                    {a.linkText}
                  </Link>
                </div>
              ))}
            </div>
          </div>
        </section>

        <section aria-labelledby="support-heading" className="border-t bg-header">
          <div className="mx-auto max-w-[1200px] px-4 py-16 text-center sm:px-8">
            <h2 id="support-heading" className="text-[26px] font-bold tracking-[-0.02em] sm:text-[30px]">
              Free, and it always will be
            </h2>
            <p className="mx-auto mt-3 max-w-[560px] text-base leading-relaxed text-soft">
              PricingKit is free and open source. If it saves you time, you can buy me a coffee.
            </p>
            <div className="mt-6 flex justify-center">
              <a
                href={SUPPORT_URL}
                className="rounded-lg transition-opacity hover:opacity-90 focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-ring"
                target="_blank"
                rel="noopener noreferrer"
              >
                {/* Buy Me a Coffee's own button, served from /public so the page loads nothing from their servers */}
                {/* eslint-disable-next-line @next/next/no-img-element -- a fixed-size static PNG; next/image adds nothing here */}
                <img src="/buy-me-a-coffee.png" alt="Buy Me a Coffee" width={217} height={61} className="h-[60px] w-auto" />
              </a>
            </div>
          </div>
        </section>
      </main>

      <SiteFooter />
    </div>
  );
}
