import Link from 'next/link';
import { Callout, CodeBlock, DocLink, DocTable } from '@/components/docs/doc-blocks';
import type { DocPage } from '../types';

export const pricingStrategies: DocPage = {
  slug: 'pricing-strategies',
  title: 'Pricing strategies',
  description:
    'A strategy turns one base price into a price for every country. PricingKit then snaps each result to a real store price point.',
  sections: [
    {
      id: 'choosing-a-strategy',
      title: 'Choosing a strategy',
      body: (
        <>
          <DocTable
            caption="Pricing strategies"
            head={['Strategy', 'Uses', 'Data']}
            rows={[
              ['PPP', 'Purchasing power parity: national currency per international dollar over the market exchange rate', 'Web app: live IMF World Economic Outlook figures (current-year estimate), else live World Bank, else the static snapshot. CLI and specs: the static World Bank snapshot synced 2026-02-01 (2024 data assumed)'],
              ['Household PPP', 'Purchasing power parity of household consumption (what people buy), the same way', 'Web app: live World Bank figures, else the static snapshot. CLI and specs: the static World Bank snapshot synced 2026-12-30 (mostly 2025 data, each figure with its own year)'],
              ['Big Mac', "The Economist's Big Mac index", '2025 (month not recorded)'],
              ['Netflix', "Netflix's standard plan price in each country", 'Snapshot of 2026-04-09'],
              ['Direct', 'Exchange rates only: the same price everywhere, converted', 'Live rates with an Open Exchange Rates key, otherwise fallback rates of 2026-02-01'],
              ['Custom', 'Your own multiplier per country, from a table or a CSV', 'Yours'],
            ]}
          />
          <p>
            Each territory is priced in the currency it uses now: the base price is converted to that currency and multiplied by the territory&apos;s
            factor relative to the base territory (not to the US directly). Index figures are used as they are, never clamped: a territory whose own figure
            is under 0.1 or over 2.0 times the US level, whose PPP data is older than the staleness limit, or which has no PPP figure gets a
            warning in the bulk review and in CLI plan warnings, and its price is left as calculated.
          </p>
          <p>
            A territory is never skipped because its currency has no live exchange rate. The bulk dialogs then use the store&apos;s own
            conversion: on Google Play its price conversion of USD 100 for the region (tax taken out), on the App Store its equalizations of
            the subscription&apos;s or in-app purchase&apos;s USA price point nearest USD 100 (each territory&apos;s proceeds over the US proceeds). Without one, the
            built-in fallback rates of 2026-02-01 are used. Either way the row carries a warning naming the source and the rate. Only when none of
            them has a rate is the territory shown as &quot;Needs a manual price&quot;: it can&apos;t be selected and nothing is applied to it, never
            a price at a rate of 1 or a zero price. The index checker has no store conversion and goes straight to the fallback rates.
          </p>
          <p>
            Compare the strategies for any base price on the public <Link href="/index-checker">index checker</Link>.
          </p>
        </>
      ),
    },
    {
      id: 'ppp-sources',
      title: 'PPP data sources',
      body: (
        <>
          <p>The web app (bulk pricing dialogs, index checker) picks each country&apos;s PPP figure from the first source that has one:</p>
          <DocTable
            caption="PPP sources, in order"
            head={['Source', 'Figure', 'Updated']}
            rows={[
              [
                'IMF World Economic Outlook',
                'Implied PPP conversion rate (PPPEX), national currency per international dollar: this year’s estimate, else the latest year before it',
                'Each April and October. On Cloudflare Workers a daily job keeps a copy and keeps the last good one if the IMF can’t be reached',
              ],
              ['World Bank', 'PPP conversion factor, GDP (PA.NUS.PPP): the latest year published, usually 1-2 years behind', 'Yearly'],
              ['Built-in index', 'The static snapshot synced 2026-02-01', 'With PricingKit releases'],
            ]}
          />
          <p>
            Each country&apos;s source and data year show in the multiplier tooltip, and the stale-data policy (<DocLink to="reference-data#stale-ppp-factors">stale PPP factors</DocLink>)
            applies to whichever figure is used, by its year. Nine territories have no IMF figure (Anguilla, Bermuda, Gibraltar, the Cayman Islands,
            Monaco, Montserrat, the Turks and Caicos Islands, Vatican City and the British Virgin Islands) and use the World Bank or the built-in index.
            The CLI and spec files use the built-in index only, so plans are reproducible offline.
          </p>
          <p>
            A live figure is divided by the exchange rate of the currency it is reported in, which for a few countries isn&apos;t their usual one:
            Liberia in US dollars (both sources), Somalia in US dollars (IMF), Bulgaria in euros (both), Zimbabwe in ZiG (both) and Sierra Leone in
            new leones (the IMF&apos;s old-leone figure is converted at 1,000 to 1). A figure whose currency has no exchange rate is not used: the
            country keeps the built-in index figure. The World Bank figures for Somalia (at the market rate, while exchange-rate feeds quote the
            official one) and Venezuela (2011) are never used.
          </p>
        </>
      ),
    },
    {
      id: 'household-ppp',
      title: 'GDP PPP or household PPP?',
      body: (
        <>
          <p>
            The <strong>PPP</strong> strategy (<code>ppp</code>) uses GDP-based PPP: the price level of everything an economy produces, including
            investment and government spending. The <strong>Household PPP</strong> strategy (<code>ppp-household</code>) uses the PPP of household
            final consumption: the goods and services people buy. It follows consumer prices more closely, so it can suit consumer apps and
            subscriptions better. The two usually differ by a few percent, more in some countries. Compare them on the{' '}
            <Link href="/index-checker">index checker</Link> before choosing; nothing changes for the PPP strategy.
          </p>
          <DocTable
            caption="Household PPP sources, in order"
            head={['Source', 'Figure', 'Updated']}
            rows={[
              ['World Bank', 'PPP conversion factor, private consumption (PA.NUS.PRVT.PP), national currency per international dollar: the latest year published', 'Yearly'],
              ['Built-in index', 'The static snapshot synced 2026-12-30 (PA.NUS.PRVT.PP over the World Bank’s conversion factor for the same year), with each country’s data year', 'With PricingKit releases'],
            ]}
          />
          <ul>
            <li>
              The IMF publishes no household consumption PPP, so the World Bank is the only live source. A country without a live figure uses the
              built-in index; one with neither (for example Taiwan, Monaco or Bermuda) uses a default multiplier of 0.5, with a warning. No country is
              left out.
            </li>
            <li>
              Liberia&apos;s and Somalia&apos;s figures are in US dollars, Sierra Leone&apos;s in new leones and Bulgaria&apos;s in euros: each is divided
              by that currency&apos;s exchange rate. Zimbabwe&apos;s latest figure (2021) matches no exchange rate today, so it uses the built-in figure
              for 2021.
            </li>
            <li>
              Figures are used as they are, never clamped. A suspect figure (under 0.1 or over 2.0 times the US level) or a stale one gets a warning,
              and the <DocLink to="reference-data#stale-ppp-factors">stale-data policy</DocLink> applies by each figure&apos;s own year: some
              countries&apos; latest figure is a few years old (Argentina&apos;s is 2021, for example).
            </li>
            <li>
              A <code>custom</code> table&apos;s PPP fill always uses GDP PPP, the same data as the <code>ppp</code> strategy.
            </li>
          </ul>
        </>
      ),
    },
    {
      id: 'in-the-web-app',
      title: 'In the web app',
      body: (
        <p>
          The bulk pricing dialogs (App Store subscriptions, Google Play base plans, and in-app purchases on both stores) take a strategy, a base
          territory and a base price, preview every country, and show the changes for review before anything is applied. App Store subscriptions
          remember their own base territory; in-app purchase bulk pricing starts from the product&apos;s own price schedule base territory.
          &quot;Include local tax so proceeds match&quot; (off by default, per run) adjusts each price by the store&apos;s own tax figures: see{' '}
          <DocLink to="pricing-by-proceeds#local-tax">Including local tax</DocLink>.
        </p>
      ),
    },
    {
      id: 'in-a-spec-file',
      title: 'In a spec file',
      body: (
        <>
          <p>
            On the command line, a <code>strategy</code> target in a <DocLink to="spec-and-rules-files">pricing spec</DocLink> spreads one base price
            the same way:
          </p>
          <CodeBlock
            example
            lang="json"
            code={`{
  "type": "strategy",
  "strategy": "ppp",
  "base": { "territory": "US", "amount": "9.99" },
  "rounding": "nearest-99"
}`}
          />
          <ul>
            <li>
              <code>strategy</code>: <code>ppp</code>, <code>ppp-household</code>, <code>bigmac</code>, <code>netflix</code>, <code>direct</code> or{' '}
              <code>custom</code>.
            </li>
            <li>
              <code>base.territory</code> may be left out when the product gives its own <code>baseTerritory</code>. The base territory is per product:
              there is no app-wide default. <code>base.currency</code> defaults to the base territory&apos;s current currency.{' '}
              <code>base.amount</code> is at most 1,000,000,000.
            </li>
            <li>
              <code>rounding</code>: <code>none</code> (the App Store default: snapping picks the price point), <code>nearest-99</code> (the Google Play
              default), <code>round-up</code>, <code>nearest-x9</code> or <code>round-up-x9</code> (see <DocLink to="pricing-strategies#rounding">Rounding</DocLink>).
            </li>
            <li>
              <code>territories</code> defaults to every priced territory. A territory with no price yet is skipped with the reason.
            </li>
            <li>
              The built-in indexes and fallback exchange rates make a plan reproducible offline. <code>exchangeRates</code> (units per US dollar, for
              example <code>{'{ "EUR": "0.92" }'}</code>, each from 0.000001 to 1,000,000,000) overrides rates, and <code>exchangeRatesAsOf</code> dates them. A currency missing from{' '}
              <code>exchangeRates</code> uses the fallback rate; one missing from both uses the store&apos;s own conversion, read at plan time
              (Google Play&apos;s price conversion, or the App Store&apos;s equalizations of the subscription&apos;s USA price point nearest USD 100, as in the bulk dialog). Each
              such territory gets a plan warning naming the source and the rate. Only with no rate anywhere is it skipped, as needing a manual price. A
              territory whose price comes out above 1,000,000,000,000,000 in its currency is skipped (<code>INVALID_TARGET</code>), asking you to check{' '}
              <code>base.amount</code> and <code>exchangeRates</code>.
            </li>
            <li>
              <code>includeLocalTax: true</code> multiplies each territory&apos;s price by its tax factor over the base territory&apos;s, read from the
              store at plan time (see <DocLink to="pricing-by-proceeds#local-tax">Including local tax</DocLink>).
            </li>
            <li>
              No strategy has a minimum price of its own: a price is the index figure, then rounding and snapping. The stores&apos; own minimums
              apply: on the App Store a target below the lowest price point snaps up to it (<code>nearest</code> or <code>ceil</code> snapping;
              with <code>floor</code>, which has no price point at or below it, the lowest price point is used and the plan warns with the
              difference from the target).
            </li>
          </ul>
        </>
      ),
    },
    {
      id: 'rounding',
      title: 'Rounding',
      body: (
        <>
          <p>
            A strategy price is rounded before it is snapped to a store price (App Store price points, Google Play&apos;s minimum and maximum). The
            bulk pricing dialogs, a spec&apos;s <code>rounding</code> and the conversion of a Google Play bulk &quot;Set fixed price&quot;
            (<code>operation.rounding</code>) take the same modes:
          </p>
          <ul>
            <li>
              <code>nearest-99</code>: the closest .99 ending (12.30 becomes 11.99, 12.70 becomes 12.99).
            </li>
            <li>
              <code>round-up</code>: the next .99 ending at or above the price (12.30 becomes 12.99).
            </li>
            <li>
              <code>nearest-x9</code>: the closest price whose last digit is 9 (4.23 becomes 4.19, 4.26 becomes 4.29; exactly halfway, 4.24, goes up).
            </li>
            <li>
              <code>round-up-x9</code>: the next price whose last digit is 9, at or above the price (4.23 becomes 4.29, 4.29 stays).
            </li>
            <li>
              <code>none</code>: only to the currency&apos;s decimals. The App Store dialogs also have <strong>Nearest tier</strong>, the closest
              price tier.
            </li>
          </ul>
          <p>
            The smallest .99 ending is 0.99, and the smallest ending in 9 is 0.09: a lower price becomes that ending. Currencies without decimals
            (JPY, KRW, and others) get the same endings in all four charm modes: 9 from 100 (123 becomes 119), 90 from 1,000 (1,234 becomes 1,190),
            whole units below 100. CFA francs (XOF, XAF) are rounded to a multiple of 100. Google Play&apos;s price range still applies after
            rounding: a price below the region&apos;s minimum is raised to it, with a warning (see{' '}
            <DocLink to="plans#google-play-price-ranges">Google Play price ranges</DocLink>).
          </p>
        </>
      ),
    },
    {
      id: 'custom-multipliers',
      title: 'Custom multipliers',
      body: (
        <>
          <p>
            The <code>custom</code> strategy prices each territory as the base price converted to its currency, times{' '}
            <code>multipliers[territory] / multipliers[base territory]</code> (the base territory&apos;s own defaults to 1). Multipliers must be between
            0.01 and 10. The table is the price you get.
          </p>
          <CodeBlock
            example
            lang="json"
            code={`{ "type": "strategy", "strategy": "custom", "base": { "territory": "US", "amount": "9.99" },
  "multipliers": { "GB": "0.95", "IN": "0.35", "BR": "0.5" } }`}
          />
          <ul>
            <li>
              Without <code>territories</code> it prices the territories in its table. With <code>&quot;all&quot;</code> or a list, a territory without a
              multiplier gets its PPP multiplier relative to the base territory (the built-in index, as the <code>ppp</code> strategy), never 1.0, and
              the plan warns, listing the filled territories and their multipliers. The fill is PPP&apos;s own ratio whatever the table gives the base
              territory. The plan then records the PPP index&apos;s age (so <code>freshness.refuseStale</code> applies), and{' '}
              <code>pppStaleness</code> may be given: <code>inflate</code> carries the filled multipliers forward with <code>cpi</code>; under the
              default cap, PPP data that is too old is still used for the fill, with a warning, as for the <code>ppp</code> strategy (see{' '}
              <DocLink to="reference-data#stale-ppp-factors">stale PPP factors</DocLink>).
            </li>
            <li>
              <code>&quot;multipliersFile&quot;: &quot;multipliers.csv&quot;</code> reads the table from a CSV next to the spec (inside the working
              directory) with <code>territory</code> and <code>multiplier</code> columns, so a price export with a <code>multiplier</code> column added
              works, including a prices CSV (<code>pricingkit export --format csv</code>): its <code>{'# pricingkit.prices v1'}</code> first line is
              skipped and so are its offer rows. Rows with an empty multiplier are skipped. Errors name the file&apos;s line numbers.
            </li>
            <li>
              The web app&apos;s bulk pricing dialogs take the same table: one <code>GB=0.9</code> per line, or the CSV. Territories the table leaves
              out are priced with their PPP multiplier (the same data as the PPP strategy) and marked &quot;PPP fill&quot; in the preview and the review;
              <strong>Copy into the table to edit</strong> adds them to your table so you can change them before reviewing (except a fill that would be
              outside 0.01 to 10 in your table&apos;s units, which stays priced from PPP and says so). The PPP data badge is shown while there are fills.
            </li>
          </ul>
        </>
      ),
    },
  ],
};

export const plans: DocPage = {
  slug: 'plans',
  title: 'Plans, confirm and undo',
  description:
    'Price changes become files you can review and commit. Applying one is confirmed with its hash, checks every price first, and keeps a log you can resume or undo.',
  sections: [
    {
      id: 'the-files',
      title: 'The files',
      body: (
        <DocTable
          caption="Plan files"
          head={['File', <code key="k">kind</code>, 'What it holds']}
          rows={[
            [
              'Plan',
              <code key="k">pricingkit.changeset</code>,
              <>
                Every change a run will make. Each op names a product and territory, the price it expects to find (<code>before</code>), the price it
                sets (<code>after</code>) and an idempotency key. Amounts are decimal strings, never floats.
              </>,
            ],
            [
              'Run log',
              <code key="k">pricingkit.applyRun</code>,
              <>
                Per-op status (<code>pending</code>, <code>ok</code>, <code>skipped</code>, <code>failed</code>), attempts, the store&apos;s response
                and the price observed before writing.
              </>,
            ],
            ['State', <code key="k">pricingkit.state</code>, 'Current prices of one or more products. Price exports import as state.'],
          ]}
        />
      ),
    },
    {
      id: 'how-a-plan-is-applied',
      title: 'How a plan is applied',
      body: (
        <ul>
          <li>
            <strong>Confirmed.</strong> A plan applies only with its hash: the first 32 hex digits of a SHA-256 hash of its app and ops, whatever its
            schema version. <code>pricingkit plan</code> and <code>pricingkit diff</code> print it; <code>pricingkit apply --confirm</code> must match
            it, checked before anything is read.
          </li>
          <li>
            <strong>Idempotent.</strong> Before writing, PricingKit reads each product and compares every territory with its op: one already at{' '}
            <code>after</code> is skipped, one at <code>before</code> is applied, anything else fails with <code>STATE_CHANGED</code> and nothing is
            sent. On Google Play the write checks again on its own read just before sending: a price changed in the meantime fails with{' '}
            <code>PRICE_CHANGED</code> and nothing is sent. <code>apply</code> says how many ops found a changed price: a resume applies them only if
            the price is back at what the plan expected; otherwise make the plan again the way it was made, from the current prices
            (<code>pricingkit plan --spec</code> or <code>--rules</code>, <code>pricingkit offer ...</code> for an offer lifecycle plan,{' '}
            <code>pricingkit undo</code> for an undo plan, or <code>pricingkit plan --workspace</code>), and keep the old plan and its run log: they
            undo what the run did apply. Applying a plan twice changes nothing the second time.
          </li>
          <li>
            <strong>Resumable.</strong> The run log is saved before every write (marking the op as attempted) and after it, so a log saved before a
            crash still shows a write that was in flight. Resuming retries only pending or failed ops; an attempted op found at its target counts as
            done. If the log can&apos;t be saved, the run stops before writing anything else.
          </li>
          <li>
            <strong>Budgeted.</strong> Every request counts against a request budget (Apple&apos;s rate-limit header feeds it too). An op starts only
            if the budget covers all its requests; otherwise the run stops and leaves the rest pending.
          </li>
          <li>
            <strong>Never guesses.</strong> If a territory&apos;s price can&apos;t be read unambiguously (for example two future App Store prices), the
            planner skips it and the executor refuses ops on it.
          </li>
          <li>
            <strong>Safe with scheduled prices.</strong> An App Store scheduled price is deleted only after its replacement exists. If that
            delete fails, the op fails and the run stops incomplete (exit 1): the territory then has two scheduled prices, and
            you delete one of them before resuming.
          </li>
        </ul>
      ),
    },
    {
      id: 'undo',
      title: 'Undo',
      body: (
        <>
          <p>
            <code>pricingkit undo &lt;plan.json&gt; &lt;run.json&gt;</code> writes the plan that reverses a run, newest first, from the{' '}
            <code>before</code> prices. It is itself a plan to review and apply. It runs offline and lists what can&apos;t be reversed: the App Store
            can&apos;t remove a territory&apos;s current price, so an op that added one is not reversible; redeemed offer codes stay redeemed. An App
            Store scheduled-price replacement whose delete failed (anything but a 404) is listed too: the territory holds two scheduled
            prices, so delete one of them in App Store Connect before applying the undo, which refuses the territory as changed until then.
          </p>
          <p>
            Undo also reverts ops that failed after being sent, since a store write that answered with an error may have taken effect; if it
            didn&apos;t, applying the revert skips it as already at target.
          </p>
        </>
      ),
    },
    {
      id: 'in-the-web-app',
      title: 'In the web app',
      body: (
        <>
          <p>
            Every bulk change ends in a review step: the number of decreases, increases and new prices, every country before and after with the
            percentage, notes about existing subscribers, and Download plan (a CSV of the changes, or the plan JSON for offers). Nothing is written
            until you apply.
          </p>
          <p>
            <strong>Store price.</strong> The strategy reviews (Google Play one-time products and base plans, App Store subscriptions and in-app
            purchases) have a Store price switch, off by default. Switched on, each country shows the store&apos;s own conversion of the
            product&apos;s current base price beside the proposed price, with the difference in percent, and the list can be sorted by that
            difference. On the App Store the figure is Apple&apos;s equalization of the price point the base territory is on now (a subscription
            uses the base territory chosen in the dialog; an in-app purchase its price schedule&apos;s base territory). On Google Play it is Google
            Play&apos;s conversion of the base region&apos;s current price, tax included. Google Play takes the price to convert without tax, so
            when the base region comes back at a different price (VAT added) PricingKit converts once more with the price scaled to match.
            The figures are read only once you switch the column on (one read per product: a few requests on the App Store, one or two on Google
            Play). A country with no figure, or whose figure is in another currency than its proposed price, shows &quot;–&quot;. Nothing is
            converted, and the column never blocks a change: it is a reference, not a price that gets applied.
          </p>
          <p>
            Google Play bulk updates are two requests: a preview (<code>dryRun: true</code>) that writes nothing, then the update carrying the
            previewed prices (<code>expectedPrices</code>). No region is ever skipped for a changed price, and no price you haven&apos;t seen is
            written: an item with a region whose price changed in between, or that the preview didn&apos;t show, is held back with nothing written
            (<code>needsReview</code>, <code>PRICE_CHANGED</code>), and the write re-checks the previewed prices against a fresh read just before
            sending. The bulk dialog then previews those items again and opens the review once more with the changed regions marked; they are
            written when you apply. A percentage change is rounded half-up to the currency&apos;s decimals (USD 9.99 +10% is USD 10.99; whole
            numbers for JPY, KRW and other zero-decimal currencies). &quot;Set fixed price&quot; names its
            currency; regions billed in another currency (or moved to a new billing currency by Google Play) get it converted with the day&apos;s
            exchange rate (for a currency without a live rate, or when live rates are unavailable: Google Play&apos;s own price conversion, then the
            built-in fallback rates), rounded as chosen (nearest .99 ending by default, up to a .99 ending, nearest or up to a price ending in 9, or only to the currency&apos;s decimals; see <DocLink to="pricing-strategies#rounding">Rounding</DocLink>) and
            checked against Google Play&apos;s price range. A non-zero amount never converts to 0 (it gets at least the currency&apos;s
            smallest unit), and an amount that converts to less than the smallest price ending (USD 0.99, or 0.09 with the endings in 9; JPY 1) is rounded up to the
            currency&apos;s decimals instead of jumping to it; the review says when either happens. The review lists each converted region with its rate and where the rate came from, and the
            update uses the preview&apos;s rates only: if a rate or its source changed in between, that item is refused and you preview again. Only a
            region whose currency has no rate in any of the three refuses its item; it is never priced at a rate of 1. A fixed price with more decimals than its currency has (USD 4.999, JPY 100.5) is
            refused, not rounded. Items selected twice, or a subscription and one of its base plans,
            write each base plan once, and the results list what was left out. If Google Play refuses the access token partway through (revoked, or
            the service account removed), the update stops there, the dialog still lists what was written before it, and you are asked to connect
            again; nothing after that point is sent.
          </p>
          <p>
            The web app keeps nothing server-side and can&apos;t resume or undo a run. The offer dialog offers its plan and run log for download so the
            command line can; for everything else, use plans and the command line when you need resume and undo.
          </p>
        </>
      ),
    },
    {
      id: 'billing-currency-changes',
      title: 'When a store changes a region\'s currency',
      body: (
        <>
          <p>
            Stores sometimes move a region to a new billing currency (Google Play moved Argentina from ARS to USD). PricingKit reads each
            region&apos;s currency from the store&apos;s live data every time, so nothing needs updating when that happens: on Google Play from a
            read-only price conversion, on the App Store from each territory&apos;s price points. Its built-in region tables are only a fallback.
          </p>
          <p>
            A Google Play price still stored in the old currency can&apos;t be sent back, and Play refuses every edit that includes it. PricingKit
            never converts it for you:
          </p>
          <ul>
            <li>
              The product and base plan pages flag the region, e.g. <code>AR: billing now in USD (was ARS 9999)</code>. A new price you type for it is
              in the new currency, and the pending change says <em>Currency change: ARS to USD</em> until you save it.
            </li>
            <li>
              <code>pricingkit plan</code> prices it in the new currency from a strategy, or from a fixed price that names the currency (
              <code>{'{ "amount": "4.99", "currency": "USD" }'}</code>). A bare amount (or one in the old currency) is read as the old currency
              and converted, and <code>percentOfCurrent</code> converts the old currency&apos;s price and then takes the percentage: both use the
              target&apos;s own <code>exchangeRates</code> (units per US dollar, optional <code>exchangeRatesAsOf</code>), else the built-in
              fallback rates, else the store&apos;s own conversion (read only then, like a strategy), and the op carries a warning naming both
              currencies, the rate and its source, for example{' '}
              <code>{"AR: billing now in USD (was ARS 9999); converted ARS 9999 to USD 6.8669 at 1 USD = 1456.11 ARS (PricingKit's built-in fallback rates (2026-02-01)), then took 110% of it"}</code>
              . Only a region no source covers is still skipped (<code>CURRENCY_MISMATCH</code>). The op goes from <code>9999 ARS</code> to{' '}
              <code>4.99 USD</code>, <code>diff</code> shows <code>currency ARS -&gt; USD</code> and a warning naming the region, and{' '}
              <code>apply</code> writes it only with the plan&apos;s hash. A plan that leaves the region out warns that it still needs a price.
              Undo can&apos;t restore the old currency&apos;s price: the undo plan lists it as not reversible.
            </li>
            <li>
              The bulk pricing dialog on a product or base plan prices the region in the new currency from the base price and flags its row (
              <code>ARS → USD</code> in the change column); it won&apos;t open the review while the region is deselected. Chosen as the base
              region, it takes a base price in the new currency, and the dialog never prefills it with the old currency&apos;s price. The bulk update of
              several products or subscriptions converts each such region: for a percentage or rounding, the stored old-currency price goes into the
              new currency with the same rates as a fixed price (the day&apos;s exchange rates, else Google Play&apos;s own conversion, else the
              built-in fallback rates) and the change applies to that; a fixed price is converted into the region&apos;s new currency as for any
              other region. The preview and the results name both currencies, the rate and its source (<code>CURRENCY_CONVERTED</code>), e.g.{' '}
              <code>AR: billing now in USD (was ARS 9999): converted to USD 9.999 at 0.001 USD per ARS (exchange rates of 2026-12-14), then the percentage applied: USD 11</code>
              , and Apply writes it only at the preview&apos;s rates (<code>RATES_CHANGED</code> otherwise: preview again). With no rate anywhere the
              item is refused (<code>MISSING_EXCHANGE_RATE</code>), and an item that would keep a region in the old currency is refused
              (<code>REGION_CURRENCY_CHANGED</code>), nothing written.
            </li>
            <li>
              Any other edit of that product or base plan (editor, bulk update, plan) is refused, by PricingKit or by Google Play, with{' '}
              <code>REGION_CURRENCY_CHANGED</code> (409) naming each region, until the region has a price in its new currency. Include it in the same
              edit and the edit goes through. PricingKit refuses before anything is sent when the edit is sent at Play&apos;s current regions version
              (base plan edits in the web app always are). PricingKit can&apos;t judge currencies at an older version, so there the edit is sent and
              Google Play decides (it may accept it). That happens in two cases: a one-time product that still has an older regions version of its
              own keeps it for an edit that doesn&apos;t give the region its new currency (an edit that does moves the product to Play&apos;s current
              regions version), and <code>apply</code> sends a base plan edit at the regions version its plan recorded, which is older once Play has
              moved on since planning.
            </li>
            <li>
              Google Play offers follow the base plan. While the base plan still has the old currency&apos;s price, an offer plan or sync priced
              with <code>fixed</code>, <code>play.absoluteDiscount</code> or <code>percentOfCurrent</code> converts it: the base plan&apos;s
              old-currency price, and a <code>fixed</code> or <code>absoluteDiscount</code> amount given for the region (read as the old currency),
              go into the new currency at the built-in fallback rates, else Google Play&apos;s own conversion, and the region gets a{' '}
              <code>CURRENCY_CONVERTED</code> warning naming both currencies and the rate. Only a region no rate covers is left out
              (<code>CURRENCY_MISMATCH</code>). A relative discount or free
              trial gets a warning. An existing offer that still prices a region the plan or rule doesn&apos;t cover in the old currency can&apos;t
              be changed, because a change sends every region: the plan refuses it (<code>REGION_CURRENCY_CHANGED</code>), and sync lists it as a{' '}
              <code>REGION_CURRENCY_CHANGED</code> manual action instead of an op. Include the region in the offer&apos;s territories, or re-price
              the base plan in the new currency first (or in the same <code>plan --spec --rules</code> run, so the offer is derived from it). A
              change of only the offer&apos;s start or end time sends no prices, so it is planned, with a warning naming the region. <code>apply</code> checks again before sending. Undo of an offer change that moved a region
              to the new currency, or that replaced its old-currency price with a relative discount (which <code>apply</code> records in the run
              log), restores the other regions and keeps that region at its new price (listed in the undo plan), since Play refuses the old
              currency.
            </li>
          </ul>
          <p>
            The App Store subscription bulk pricing dialog prices each territory in the currency its current price is in (the built-in table only
            for a territory with no price yet). On Apply, a territory Apple now bills in another currency than the review is converted: the
            reviewed price goes into Apple&apos;s currency at the day&apos;s exchange rate (for a currency without one, the App Store&apos;s own
            price equalizations, then PricingKit&apos;s built-in rates) and snaps to Apple&apos;s nearest price point in it, and a warning after
            the update names both currencies, the rate and its source. Only a territory no rate covers is skipped (<code>CURRENCY_MISMATCH</code>).
            If Apple&apos;s price points come back without their territory&apos;s currency, the territory isn&apos;t skipped: PricingKit takes the
            currency from Apple&apos;s territory list, else its built-in territory table when that agrees with the review, else the review&apos;s
            currency (taken from the subscription&apos;s live price), and the Apply message warns naming the source and any currency the table
            gave instead. Converted territories are written at the converted price. If any other territory has a live price point that isn&apos;t exactly the price the review showed (another
            amount or currency), nothing is sent: deselect those territories and apply again. Reviewing again doesn&apos;t help, since the review
            takes its prices from the built-in price table, not Apple&apos;s live price points.
          </p>
        </>
      ),
    },
    {
      id: 'google-play-price-ranges',
      title: 'Google Play\'s price ranges',
      body: (
        <>
          <p>
            Google Play accepts prices only within a range in each country, the same range for one-time products and subscriptions. The Google Play
            Developer API doesn&apos;t report them; Google publishes them on its{' '}
            <a href="https://play.google.com/supported-locations">supported locations</a> page (linked from{' '}
            <a href="https://support.google.com/googleplay/android-developer/table/3541286">Play Console help</a>). PricingKit carries a copy of
            that table: the version Google dates 2026-09-28, transcribed on 2026-12-14 (see{' '}
            <DocLink to="reference-data#built-in-data">reference data</DocLink>). Each new Google Play base price is checked against it before
            anything is sent, and no country is ever skipped because of its range:
          </p>
          <ul>
            <li>
              <strong>Below the minimum:</strong> the price is raised to the country&apos;s minimum, like the App Store&apos;s lowest price point,
              with a warning naming the country, the computed price and the minimum (<code>RAISED_TO_STORE_MINIMUM</code>). The bulk pricing
              dialogs&apos; review and the bulk update&apos;s preview show the raised price, and that is what Apply sends; in{' '}
              <code>pricingkit plan</code> the op&apos;s new price is the minimum and the warning is a plan warning (with{' '}
              <code>measure: proceeds</code>, the op&apos;s note says the price was raised and estimates no proceeds); the product and base plan
              editors send the minimum and show the warning after saving. A price you don&apos;t change is never judged.
            </li>
            <li>
              <strong>Above the maximum:</strong> the price is sent unchanged, with a warning (<code>ABOVE_STORE_MAXIMUM</code>). Eligible developers
              can ask Google for a higher maximum (USD 10,000 or the local equivalent), which PricingKit can&apos;t see.
            </li>
            <li>
              <strong>Another currency, or no listed range:</strong> if Google Play now bills a country in a different currency from the table, or
              the country has no listed range (purchases aren&apos;t available there, or it is one of the &quot;rest of the world&quot; countries
              that can&apos;t have their own price), its price isn&apos;t checked or changed. Nothing is converted.
            </li>
          </ul>
          <p>
            Google&apos;s current ranges may differ from the copy. When Google Play refuses a price as out of range, PricingKit reports it as{' '}
            <code>PRICE_OUT_OF_RANGE</code> (422), naming the region when Google does and quoting Google&apos;s own message. Google Play refuses
            the whole write, so nothing in that product or base plan changes. This applies to the product and base plan editors, the bulk update
            (shown as the item&apos;s error) and <code>pricingkit apply</code>, base prices and offers alike. Change that region&apos;s price, or
            leave the region out, and try again.
          </p>
          <p>
            <strong>Google Play offer prices</strong> follow the same rule wherever a plan or sync decides them: a <code>fixed</code> price or a{' '}
            <code>percentOfCurrent</code> result below the country&apos;s minimum becomes the minimum, and for <code>play.absoluteDiscount</code>,
            where Google Play works the price out itself, the amount off is lowered so the estimated offer price is the minimum. The plan shows the
            raised price (or smaller amount off) with a <code>RAISED_TO_STORE_MINIMUM</code> warning, and that is what <code>pricingkit apply</code>{' '}
            sends. A <code>fixed</code> or <code>percentOfCurrent</code> price that isn&apos;t below the base price over the phase takes the highest
            Play price below it, at least the minimum, with a warning; if the minimum itself isn&apos;t below the base price, the minimum is written
            with a warning (Play may refuse it). An amount off that would leave less than the minimum is skipped as not below the base price. Above the
            maximum the price stays, with <code>ABOVE_STORE_MAXIMUM</code>. Relative discounts and free phases aren&apos;t checked. Apply never
            changes a planned price: a plan made before this check, or edited by hand, is sent as it is and the run notes each price outside the
            range (a <code>WARNING</code> on the op).
          </p>
        </>
      ),
    },
    {
      id: 'base-prices-from-the-cli',
      title: 'Base prices from the CLI',
      body: (
        <>
          <p>
            <code>pricingkit apply --allow-base-prices</code> applies plans that change base prices: from a <code>pricingkit.spec</code>, a combined{' '}
            <code>plan --spec --rules</code>, or the undo plan of such a run. Without the flag, a plan with base-price ops is refused before any store
            request. The same safety applies as for offers: the hash, the run log, <code>--resume</code>, <code>undo</code>, the product checked
            against the plan&apos;s app, and the <code>PRICINGKIT_EXPECT_*</code> pins.
          </p>
          <Callout tone="warn" title="Try it on a test app before relying on it for the App Store.">
            Two App Store Connect behaviours it relies on are not yet confirmed against a real account: that an immediate price change replaces the
            territory&apos;s older price entries, and that a second scheduled price can be created before the old one is deleted. The executor re-reads
            every territory before writing and refuses anything ambiguous, so the failure mode is a refused or unverified op, not a silent wrong price;
            but run a small plan on a test app first. Google Play base plans and one-time products don&apos;t have this caveat.
          </Callout>
        </>
      ),
    },
    {
      id: 'library',
      title: 'As a library',
      body: (
        <>
          <p>
            <code>src/lib/pricing</code> is a framework-free TypeScript core (no Next.js or React; a test checks the whole import graph) shared by the
            web app and the command line:
          </p>
          <CodeBlock
            example
            lang="ts"
            code={`import { buildChangeSet, applyChangeSet, buildUndoChangeSet, serializeChangeSet } from '@/lib/pricing';
import { AppleAdapter } from '@/lib/adapters';
import { AppleKeyTokenSource } from '@/lib/key-token-source';
import { RequestBudget } from '@/lib/utils/request-budget';

const budget = new RequestBudget();                       // 3600 requests/hour by default
const tokens = new AppleKeyTokenSource({ privateKey, keyId, issuerId }); // signs 20-minute JWTs
const apple = new AppleAdapter({ tokens, bundleId: 'com.example.app', budget });
const product = { platform: 'apple', type: 'subscription', id: '1234567890' } as const;

const state = await apple.fetchState(product);
const { resolved } = await apple.resolvePricePoints(product, {
  GB: { currency: 'GBP', amount: '26.10' },               // snapped to a live price point
});
const plan = buildChangeSet({ app: { bundleId: 'com.example.app' }, products: [{ state, targets: resolved }] });
await writeFile('plan.json', serializeChangeSet(plan));   // review, commit

const run = await applyChangeSet(plan, { adapter: apple, budget, onUpdate: saveRunLog });
const undo = buildUndoChangeSet(plan, run);               // itself a plan to review and apply`}
          />
        </>
      ),
    },
  ],
};

export const existingSubscribers: DocPage = {
  slug: 'existing-subscribers',
  title: 'Existing subscribers',
  description:
    'Every base-price change in a plan is classified per territory by what existing subscribers see: a lower price, nothing, a notice, or a request for consent.',
  sections: [
    {
      id: 'classes',
      title: 'Classes',
      body: (
        <>
          <DocTable
            caption="Existing-subscriber classes"
            head={['Class', 'Meaning']}
            rows={[
              [<code key="k">decrease</code>, 'App Store: existing subscribers renew at the lower price. Google Play: new purchases only (see below).'],
              [
                <code key="k">increase-to-new-subscribers-only</code>,
                <>
                  App Store with <code>preserveCurrentPrice</code> (the default), or any Google Play base plan change.
                </>,
              ],
              [<code key="k">increase-within-no-consent-threshold</code>, 'App Store: subscribers are notified; no consent needed.'],
              [<code key="k">increase-needs-consent</code>, 'App Store: subscribers must agree before renewal, or the subscription expires.'],
              [
                <>
                  <code>new-price</code> / <code>unchanged</code>
                </>,
                'No current price / the same amount.',
              ],
            ]}
          />
          <p>
            <code>pricingkit diff</code> shows the class in an &quot;Existing subscribers&quot; column, and the web app&apos;s App Store subscription
            preview shows the same.
          </p>
        </>
      ),
    },
    {
      id: 'app-store-rules',
      title: 'App Store rules',
      body: (
        <>
          <p>
            Consent is needed if the storefront always requires it (Austria, Germany, Poland, Republic of Korea), or the subscriber had an increase in
            the last 12 months, or the increase is both more than 50% and above the storefront&apos;s threshold (for example US$5 per period, or US$50 a
            year for annual subscriptions; local amounts per storefront come from Apple&apos;s table, transcribed on 2026-10-27).
          </p>
          <ul>
            <li>
              PricingKit can&apos;t read the price history. Give <code>{'"consent": { "lastIncreaseAt": "2026-03-01" }'}</code> (or per territory);
              otherwise no recent increase is assumed and the plan says so. A date PricingKit can&apos;t use (it must be a real day), or one after the
              change takes effect, counts as needing consent.
            </li>
            <li>
              Give <code>&quot;billingPeriod&quot;: &quot;P1Y&quot;</code> for annual subscriptions (<code>P12M</code>, <code>P52W</code> and <code>P365D</code> count as
              annual too); otherwise the lower non-annual threshold is used. A period longer than a year is refused, since neither store bills one.
            </li>
            <li>
              An op with <code>preserveCurrentPrice: false</code> moves existing subscribers to the new price. <code>diff</code> always marks it MOVES
              EXISTING SUBSCRIBERS and warns at the top. The undo plan of such a decrease raises the price back for new subscribers only, with a warning,
              rather than raising existing subscribers&apos; price.
            </li>
          </ul>
        </>
      ),
    },
    {
      id: 'google-play-rules',
      title: 'Google Play rules',
      body: (
        <p>
          A base plan price change applies to new purchases. Existing subscribers stay on their price in a legacy cohort until it is migrated, and
          PricingKit doesn&apos;t migrate cohorts. <code>ifMigrated</code> says what a migration would need: decreases need no approval; an increase can
          be an opt-out (notice only) increase if it is at most the greater of 50% and 17 US cents a day, at most once a year, in a country that allows
          it (not checked); otherwise subscribers must opt in.
        </p>
      ),
    },
    {
      id: 'refusing-a-plan',
      title: 'Refusing a plan that needs consent',
      body: (
        <>
          <p>
            <code>{'"consent": { "maxIncreaseWithoutConsent": true }'}</code> on a spec product refuses the whole plan (<code>CONSENT_REQUIRED</code>,
            nothing written) if any territory would need consent.
          </p>
          <Callout title="These are planner notes.">
            The classes stored in a plan are not covered by its hash, so anyone can edit them without changing the hash you confirm.{' '}
            <code>pricingkit diff</code> recomputes the class of every immediate subscription price change from the op (before, after,{' '}
            <code>preserveCurrentPrice</code>, covered by the hash) and the note&apos;s inputs (effective date, billing period, last increase, exchange
            rate), shows that value and prints a WARNING where a stored note disagrees. The inputs come from the note and are not covered by the hash,
            so someone who edits a class and its inputs together gets no WARNING: diff marks a class the inputs changed &quot;(inputs from note)&quot;
            and lists the inputs it used under the planner notes, so check them. Scheduled changes show the stored class marked
            &quot;(unverified)&quot;. Sources and what isn&apos;t encoded are listed in <code>src/lib/pricing/price-increase.ts</code>.
          </Callout>
        </>
      ),
    },
  ],
};

export const pricingByProceeds: DocPage = {
  slug: 'pricing-by-proceeds',
  title: 'Pricing by proceeds',
  description:
    'Target what you receive, net of tax and the store’s commission, instead of the price the customer pays.',
  sections: [
    {
      id: 'proceeds-targets',
      title: 'Proceeds targets',
      body: (
        <>
          <p>
            On a spec product, <code>&quot;measure&quot;: &quot;proceeds&quot;</code> makes <code>fixed</code> and <code>strategy</code> targets mean
            your proceeds. <code>percentOfCurrent</code> keeps meaning the customer price.
          </p>
          <CodeBlock
            example
            lang="json"
            code={`{ "product": { "platform": "google", "type": "subscription", "productId": "pro", "basePlanId": "annual" },
  "targets": { "type": "strategy", "strategy": "ppp", "base": { "territory": "US", "amount": "25.00" } },
  "measure": "proceeds", "commission": "0.15" }`}
          />
        </>
      ),
    },
    {
      id: 'app-store',
      title: 'App Store',
      body: (
        <>
          <p>
            Each territory snaps to the price point whose <code>proceeds</code>, as App Store Connect reports it for the subscription&apos;s price
            points, is nearest the target; <code>snap</code> applies to proceeds.
          </p>
          <Callout title="Your account's rate.">
            That figure is Apple&apos;s per-price-point proceeds, and it follows your account&apos;s rate: on an account in the App Store Small
            Business Program it is the 15% commission figure (confirmed on a real account, December 2026). On a standard account, the lower
            commission on a subscription&apos;s second year of paid service isn&apos;t used: price points also report <code>proceedsYear2</code>,
            which PricingKit doesn&apos;t read, so proceeds targets are matched against first-year proceeds.
          </Callout>
        </>
      ),
    },
    {
      id: 'google-play',
      title: 'Google Play',
      body: (
        <p>
          Play reports tax but not its fee, so PricingKit asks Play&apos;s price conversion for <code>target / (1 - commission)</code> as the
          tax-exclusive price. <code>&quot;commission&quot;</code> defaults to <code>&quot;0.15&quot;</code> (Play&apos;s rate for subscriptions, and for
          the first US$1M a year of one-time products in the 15% tier); set <code>&quot;0.30&quot;</code> if that is your rate. Play proceeds are
          estimates: (price - tax) x (1 - commission).
        </p>
      ),
    },
    {
      id: 'in-the-plan',
      title: 'In the plan',
      body: (
        <p>
          Plans record per op the proceeds before and after (App Store) or the estimated proceeds and Play&apos;s tax (<code>priceChanges</code>), and{' '}
          <code>pricingkit diff</code> shows Proceeds and Tax columns. Like the existing-subscriber classes, these are planner notes not covered by the
          plan hash, and <code>diff</code> marks them as such. Only store-reported proceeds (App Store) go into the ops themselves.
        </p>
      ),
    },
    {
      id: 'local-tax',
      title: 'Including local tax',
      body: (
        <>
          <p>
            Customer prices include VAT or GST in most countries (about 20% in the UK and much of the EU, up to 27%), while US prices on both stores
            leave sales tax out. A strategy sets the customer price, so a &quot;PPP-equivalent&quot; price in a VAT country pays you less than the same
            equivalent in the US. Including local tax raises each country&apos;s price by its tax relative to the base territory&apos;s, so proceeds
            line up. It is opt-in and off by default: the &quot;Include local tax so proceeds match&quot; checkbox in the bulk pricing dialogs, or{' '}
            <code>includeLocalTax: true</code> on a spec&apos;s <code>strategy</code> target. The base amount stays a customer price.
          </p>
          <CodeBlock
            example
            lang="json"
            code={`{ "type": "strategy", "strategy": "ppp", "base": { "territory": "US", "amount": "9.99" }, "includeLocalTax": true }`}
          />
          <ul>
            <li>
              <strong>The figures are the stores&apos; own</strong>, never a table PricingKit keeps. App Store: each territory&apos;s customer price over its
              proceeds, divided by the US one&apos;s, from the equalizations of the USA price point nearest USD 100 (the same read as the store&apos;s
              conversion). Apple&apos;s commission is the same in every territory, so it cancels out, and what is left is the tax plus any levy Apple
              takes out of proceeds there. Google Play: each region&apos;s price over its price before tax, from Play&apos;s price conversion.
            </li>
            <li>
              The factor applied is the territory&apos;s over the base territory&apos;s, after the strategy&apos;s multiplier and exchange rate and before
              rounding, snapping and Google Play&apos;s minimum price, so what you review is what is sent.
            </li>
            <li>
              Factors are used as read, never capped. A territory whose own factor is outside 1.00 to 1.35 gets a warning and keeps the factor. A
              territory with no figure is priced without the adjustment, with a warning; a base territory with none (or figures that couldn&apos;t be
              read) prices every territory without it, with one warning. Nothing is skipped.
            </li>
            <li>
              The review shows, per territory, the factor, where it came from and the price without it. Plans record the factor, its source, when it
              was read and the target without it in each op&apos;s <code>priceChanges</code> note (not covered by the plan hash), and{' '}
              <code>pricingkit diff</code> lists them.
            </li>
            <li>
              It costs no extra request on Google Play. On the App Store it reads the store&apos;s conversion (two requests per product) if it
              wasn&apos;t read already.
            </li>
          </ul>
          <Callout title="Not with measure: proceeds.">
            For a strategy target, <code>&quot;measure&quot;: &quot;proceeds&quot;</code> gives the same ratio between territories, but the base amount then
            means proceeds, so the base territory itself is repriced, and on Google Play it needs an assumed commission. Including local tax keeps your
            base price as it is. A spec product with both is refused (<code>LOCAL_TAX_WITH_PROCEEDS</code>), as they would take the tax out twice.
          </Callout>
          <Callout title="Not yet confirmed on a test app.">
            Whether Google Play reports a tax amount for every region (a region without one gets a warning, never a guess of no tax), and whether
            it includes anything besides VAT or GST.
          </Callout>
        </>
      ),
    },
  ],
};

export const referenceData: DocPage = {
  slug: 'reference-data',
  title: 'Reference data and freshness',
  description: 'Every built-in data set has a date. Plans and the web app show how old the data behind a price is, and warn when it is stale.',
  sections: [
    {
      id: 'built-in-data',
      title: 'Built-in data',
      body: (
        <DocTable
          caption="Built-in reference data"
          head={['Data', 'As of', 'Stale after (default)']}
          rows={[
            ['PPP snapshot (World Bank)', 'Synced 2026-02-01; 2024 data assumed (per-country years weren’t recorded)', '913 days'],
            ['Live PPP (IMF World Economic Outlook, web app)', 'The edition’s last-modified date', '240 days'],
            ['Household PPP snapshot (World Bank, pppHousehold)', 'Synced 2026-12-30; 2025 data (a few countries older, each figure with its year)', '913 days'],
            ['Big Mac index', '2025 (month not recorded)', '400 days'],
            ['Netflix price index', '2026-04-09', '400 days'],
            ['Fallback exchange rates', '2026-02-01', '45 days'],
            ['Live exchange rates', 'When fetched', '7 days'],
            ['App Store price tier table (web previews)', '2026-02-02', '180 days'],
            ['App Store price increase thresholds (existing subscribers)', '2026-10-27', '180 days'],
            ['Google Play price ranges (Google’s version of 2026-09-28)', '2026-12-14 (transcribed)', '180 days'],
          ]}
        />
      ),
    },
    {
      id: 'in-plans',
      title: 'In plans',
      body: (
        <>
          <p>
            Plans record the data their strategy targets came from and its age (<code>dataFreshness</code>). <code>pricingkit diff</code> lists it, and
            stale data is a plan warning. The existing-subscriber notes count too: an App Store increase with{' '}
            <code>preserveCurrentPrice: false</code> is judged against Apple&apos;s threshold table (<code>priceIncreaseThresholds</code>), and a Google
            Play migration check that converted 17 US cents a day with the fallback rates records <code>fallbackExchangeRates</code>. A plan with
            Google Play prices records <code>playPriceRanges</code>, the{' '}
            <DocLink to="plans#google-play-price-ranges">price range table</DocLink> they were checked against. Spec exchange rates can carry <code>exchangeRatesAsOf</code>.
          </p>
          <CodeBlock
            example
            lang="json"
            code={`"freshness": { "maxAgeDays": { "ppp": 900, "fallbackExchangeRates": 30 }, "refuseStale": true }`}
          />
          <p>
            A top-level <code>freshness</code> in the spec changes the limits, and <code>refuseStale</code> refuses a plan built on stale data. The web
            app shows the same as badges (index checker, bulk pricing dialogs), with the live exchange-rate timestamp.
          </p>
        </>
      ),
    },
    {
      id: 'stale-ppp-factors',
      title: 'Stale PPP factors',
      body: (
        <>
          <p>
            PPP conversion factors are annual and lag. For high-inflation currencies an old factor against today&apos;s exchange rate prices badly. With
            the <code>ppp</code> and <code>ppp-household</code> strategies (and the territories a <code>custom</code> table fills from PPP), no
            territory is left unpriced because its PPP data is old. <code>ppp</code> judges every territory by the GDP snapshot&apos;s one data year;{' '}
            <code>ppp-household</code> by each country&apos;s own figure year, and marks the <code>pppHousehold</code> freshness entry instead:
          </p>
          <ul>
            <li>
              <code>{'"pppStaleness": { "mode": "cap", "maxAgeYears": 3 }'}</code> (the default) prices territories whose PPP data is older with
              that data as it is, and warns on each of them. The plan&apos;s PPP freshness entry is then marked stale, even within its{' '}
              <code>maxAgeDays</code>, so <code>freshness.refuseStale</code> refuses the plan.
            </li>
            <li>
              <code>&quot;mode&quot;: &quot;inflate&quot;</code> carries the factor forward with <code>cpi</code>, in one of two forms (one per
              table; the base territory&apos;s entry is required):
              <ul>
                <li>
                  Ratios: each territory&apos;s CPI now over its CPI in the data year, the base territory&apos;s over the same years, so the
                  multiplier becomes multiplier x cpi[t] / cpi[base]. One base ratio fits one data year: with <code>ppp-household</code>, a plan
                  whose stale territories have figures from different years is refused (<code>INVALID_SPEC</code>, naming the years and territories).
                </li>
                <li>
                  CPI levels by year: each territory and the base are compared over the territory&apos;s own data year, up to the latest year both
                  give, as <code>/api/ppp</code> does. This works whatever the territories&apos; data years.
                </li>
              </ul>
              Territories without CPI (no ratio, or no level for their data year and a later one) are priced as under cap.
            </li>
          </ul>
          <CodeBlock
            example
            lang="json"
            code={`"pppStaleness": {
  "mode": "inflate",
  "cpi": {
    "US": { "2021": "100", "2025": "118.2", "2026": "121.5" },
    "AR": { "2021": "100", "2025": "1650", "2026": "2290" }
  }
}`}
          />
          <p>
            The web app&apos;s <code>/api/ppp</code> applies the same policy per country to whichever live figure it uses, by that figure&apos;s year (
            <code>?pppStale=cap|inflate&amp;pppMaxAge=3</code>): capped countries keep their old figure, flagged <code>pppStale</code>, and inflate
            uses World Bank CPI (FP.CPI.TOTL) relative to the US (without CPI data, the old figure as under cap). Household PPP figures, live or
            built-in, are judged by their own year; inflate applies only to live figures: a built-in household entry is a ratio from its data year,
            so a stale one is used as it is and flagged, as under cap. The bulk pricing dialogs price those countries and show a note on each.
          </p>
        </>
      ),
    },
    {
      id: 'apple-tier-table',
      title: 'App Store tier table',
      body: (
        <>
          <p>The web app&apos;s App Store previews use a static price tier table. Regenerate it from the live API (read-only), then review the diff:</p>
          <CodeBlock lang="bash" code={`npx --no-install tsx scripts/fetch-apple-price-tiers.ts --iap <in-app purchase ID>   # --dry-run to check without writing`} />
          <p>
            It needs App Store Connect credentials in the command line&apos;s <code>ASC_*</code> variables (see{' '}
            <DocLink to="cli-install">Install and credentials</DocLink>).
          </p>
        </>
      ),
    },
  ],
};
