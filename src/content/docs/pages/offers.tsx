import { Callout, CodeBlock, DocLink, DocTable } from '@/components/docs/doc-blocks';
import type { DocPage } from '../types';

export const appleOffers: DocPage = {
  slug: 'apple-offers',
  title: 'Apple offers',
  description:
    'App Store subscription offers in plan files: introductory offers, promotional offers, offer codes and win-back offers, priced per territory from a rule.',
  sections: [
    {
      id: 'in-the-web-app',
      title: 'In the web app',
      body: (
        <>
          <p>
            An App Store subscription&apos;s page lists its offers (introductory, promotional, offer codes, win-back) with their terms and every
            territory&apos;s price, read from App Store Connect&apos;s relationships only: a price without a territory, price point or currency is shown
            as a problem, never guessed.
          </p>
          <p>The Offers card can change offers in these ways:</p>
          <ul>
            <li>
              <strong>Create from rule:</strong> a new promotional offer (duration, mode, offer code and name) priced by one of the same options as
              base prices: a percent of each territory&apos;s own current price (basis), a fixed price per territory (one per line, e.g.{' '}
              <code>GB=15.99</code>, each in the territory&apos;s billing currency), or an index strategy (see{' '}
              <DocLink to="apple-offers#pricing-by-strategy">Pricing by strategy</DocLink>), with optional rounding, then snapped to each territory&apos;s
              price points (nearest, down or up).
            </li>
            <li>
              <strong>Update prices to rule:</strong> re-price an existing promotional offer to such a rule. Its terms stay as they are.
            </li>
            <li>
              <strong>Deactivate / Activate</strong> an offer code, introductory offer or win-back offer (whichever applies to its current state).
              Deactivating an offer code marks it inactive, so its codes can no longer be redeemed (codes already redeemed keep their offer); Activate
              turns it back on. Deactivating an introductory or win-back offer ends it: it sets the offer&apos;s end date (asked for, today by default),
              in every territory for an introductory offer. Activate removes the end date. Nothing is deleted. Promotional offers have no active switch
              or end date in App Store Connect, so they have no such buttons.
            </li>
          </ul>
          <p>
            Offers with read problems are view-only. Offer code prices can&apos;t be changed (App Store Connect&apos;s API doesn&apos;t allow it), and
            creating offer codes, introductory or win-back offers, and deleting offers, are done from the command line. Not yet confirmed against App
            Store Connect: whether it accepts an end date in the past, and whether an offer still runs on its end date or stops the day before.
          </p>
          <p>
            Each previews first, then shows the review step (for prices, every territory&apos;s offer price before and after and what is left out; for
            Deactivate / Activate, the active switch or end date before and after). Apply sends the plan with its hash. The web flow keeps nothing and can&apos;t resume or undo, so download the plan (
            <code>&lt;plan&gt;.json</code>) and, after applying, the run log (<code>&lt;plan&gt;.run.json</code>). With them the command line can:
          </p>
          <ul>
            <li>
              resume an incomplete run: <code>pricingkit apply &lt;plan&gt;.json --confirm &lt;hash&gt; --resume &lt;plan&gt;.run.json</code>
            </li>
            <li>
              undo it: <code>pricingkit undo &lt;plan&gt;.json &lt;plan&gt;.run.json</code> writes <code>&lt;plan&gt;.undo.json</code>; review it, then{' '}
              <code>pricingkit apply &lt;plan&gt;.undo.json --confirm &lt;its hash&gt; --force-delete</code> (<code>--force-delete</code> only for the
              undo of a create, which deletes the offer; undoing Deactivate / Activate switches it back)
            </li>
          </ul>
        </>
      ),
    },
    {
      id: 'offer-plan-specs',
      title: 'Offer plan specs',
      body: (
        <>
          <p>
            Offers use the same plan files as base prices. Plan them from an offer plan spec; several products go in one spec, each with its own key
            (Apple needs promotional offer codes to be unique across a subscription group):
          </p>
          <CodeBlock
            example
            lang="json"
            code={`{
  "kind": "pricingkit.offerPlanSpec", "schemaVersion": 1, "app": { "bundleId": "com.example.app" },
  "offers": [{
    "id": "example_annual_50", "name": "Half off a year", "kind": "apple.promo",
    "productRef": { "platform": "apple", "type": "subscription", "id": "1234567890" },
    "mode": "PAY_UP_FRONT", "duration": "P1Y", "territories": "all", "syncWithBase": true,
    "pricing": { "type": "percentOfCurrent", "percent": "50", "basis": "totalOverDuration", "snap": "nearest" }
  }]
}`}
          />
          <CodeBlock
            example
            lang="bash"
            code={`pricingkit plan --spec offers.json --out offers-plan.json
pricingkit diff offers-plan.json
pricingkit apply offers-plan.json --confirm <hash from diff>`}
          />
        </>
      ),
    },
    {
      id: 'pricing-from-a-rule',
      title: 'Pricing from a rule',
      body: (
        <ul>
          <li>
            Each territory&apos;s price is that territory&apos;s own current price times the rule, snapped to its own price points (ties go lower).
          </li>
          <li>
            <code>basis</code>: <code>perPeriod</code> (current price x percent) or <code>totalOverDuration</code> (the price over the offer&apos;s whole
            duration, for example a 1-year pay-up-front offer on a monthly plan is 12 x price x percent). An offer plan spec needs both{' '}
            <code>basis</code> and <code>snap</code> (<code>nearest</code>, <code>floor</code> or <code>ceil</code>); only a rules file may leave{' '}
            <code>basis</code> out. A pay-up-front promotional offer&apos;s price is the total for its whole duration.
          </li>
          <li>
            The preview flags a territory where snapping moves the price by more than 5%. When the snapped price isn&apos;t below the current price
            over the same time, the offer takes the highest price point below it instead (or, if there is none, the snapped price) and the plan warns
            with the target and the price used; the territory isn&apos;t skipped. When{' '}
            <code>snap</code> is <code>floor</code> or <code>ceil</code> and the territory has no price point on that side of the target (for example a
            target below its lowest point), the territory isn&apos;t skipped: the offer takes the nearest price point it has, and the plan warns with the
            difference from the target.
          </li>
        </ul>
      ),
    },
    {
      id: 'pricing-by-strategy',
      title: 'Pricing by strategy',
      body: (
        <>
          <p>
            Offers take the same strategies as base prices: <code>ppp</code>, <code>bigmac</code>, <code>netflix</code>, <code>direct</code> and{' '}
            <code>custom</code>. Give the offer&apos;s price in one territory as <code>base</code>; every other territory is priced from it exactly as a
            base-price spec&apos;s <code>strategy</code> target is (each territory&apos;s billing currency, your <code>exchangeRates</code>, then the
            built-in fallback rates, then the store&apos;s own conversion), then snapped and checked by the offer rules above: an offer price that
            isn&apos;t below the base price takes the highest price point (Google Play: the highest Play price) below it, with a warning.
          </p>
          <CodeBlock
            example
            lang="json"
            code={`"pricing": {
  "type": "strategy",
  "strategy": "custom",
  "base": { "territory": "US", "amount": "29.99" },
  "multipliersFile": "offer-multipliers.csv",
  "rounding": "nearest-99"
}`}
          />
          <ul>
            <li>
              <code>base.amount</code> is in the same unit as the offer&apos;s own price: the total for the whole duration for a pay-up-front offer, the
              price of one period for pay as you go. It is at most 1,000,000,000.
            </li>
            <li>
              <code>custom</code> takes <code>multipliers</code> (or, in the CLI, <code>multipliersFile</code>); a territory the table leaves out is
              priced with its PPP multiplier relative to the base territory, and the plan lists it as a PPP fill. <code>pppStaleness</code>,{' '}
              <code>exchangeRates</code> and <code>exchangeRatesAsOf</code> work as in a spec (each rate from 0.000001 to 1,000,000,000).
            </li>
            <li>
              A territory no exchange rate covers (not yours, not the built-in table, not the store&apos;s conversion) isn&apos;t priced at a made-up rate: it is skipped with the reason. Sync from a rules file uses your rates and the built-in table only, and lists such a territory as a manual
              action.
            </li>
            <li>
              <code>rounding</code> (<code>none</code>, <code>nearest-99</code>, <code>round-up</code>, <code>nearest-x9</code>, <code>round-up-x9</code>;
              see <DocLink to="pricing-strategies#rounding">Rounding</DocLink>) defaults to <code>none</code> on the App Store
              and <code>nearest-99</code> on Google Play, as in a spec. <code>percentOfCurrent</code> and <code>fixed</code> pricing take{' '}
              <code>rounding</code> too; without it they snap only, as before.
            </li>
            <li>
              The plan records the reference data used (the index, PPP for fills, the exchange rates) in its data freshness, and its warnings say how
              each offer was priced; <code>pricingkit diff</code> shows them.
            </li>
            <li>
              Rules files take <code>strategy</code> pricing too (App Store and Google Play): each sync prices the offer from the strategy again and
              checks it against the base prices the plan sets.
            </li>
          </ul>
          <p>
            In the web app, the App Store promotional offer dialog and each phase of the Google Play offer edit have the same choice: pick the
            strategy, the base territory and the offer&apos;s price there, the rounding, and for <code>custom</code> type or paste the multiplier table
            (as in the bulk price modals). The server prices it like a plan made from a spec, with the operator&apos;s exchange rates (recorded in the
            plan&apos;s warnings with their date) where it has them (a rate outside 0.000001 to 1,000,000,000 per US dollar, such as
            bitcoin&apos;s, is left out), else the built-in fallback rates, else the store&apos;s own conversion. The
            preview shows each territory&apos;s strategy price, multiplier and its source, a rate from the fallback table or the store, and marks PPP
            fills, which you can copy into the table to edit; the review lists the same for every price that changes.
          </p>
        </>
      ),
    },
    {
      id: 'what-a-plan-can-do',
      title: 'What a plan can do',
      body: (
        <>
          <p>
            Offer ops: <code>createOffer</code>, <code>updateOfferPrices</code> (promotional offers), <code>deactivateOffer</code> /{' '}
            <code>activateOffer</code>, and <code>deleteOffer</code>. Each names the offer by its key (promotional offer code, offer code name, win-back
            offer ID) and carries the offer&apos;s terms and every territory&apos;s price before and after.
          </p>
          <ul>
            <li>Applying needs the plan&apos;s hash; nothing is read or sent otherwise.</li>
            <li>
              Offers are found by key, so a create that errored but took effect is recognised on resume and never sent twice. Introductory offers (one
              store resource per territory) resume territory by territory, and territories with an overlapping introductory offer are left out.
            </li>
            <li>
              The planner refuses what App Store Connect would refuse: an 11th promotional offer on a subscription (counting the ones the same plan creates), changing an existing offer&apos;s duration, mode or
              periods, or re-pricing an offer code or win-back offer.
            </li>
            <li>
              Deleting an offer needs <code>--force-delete</code>: App Store Connect&apos;s API doesn&apos;t report redemptions. Offer codes can&apos;t be
              deleted at all; undo deactivates them, and codes already redeemed stay redeemed.
            </li>
            <li>
              <code>pricingkit offer deactivate|activate|delete</code> plans one lifecycle change of an existing offer (deactivating an introductory or
              win-back offer sets its end date, <code>--end-date</code>). See <DocLink to="cli-commands">Commands</DocLink>.
            </li>
          </ul>
          <Callout>
            Before reading or writing a subscription, PricingKit checks it belongs to the plan&apos;s app. App Store Connect API keys work across a
            team&apos;s apps, so a subscription ID copied from another app is refused with <code>APP_MISMATCH</code>.
          </Callout>
        </>
      ),
    },
    {
      id: 'known-gaps',
      title: 'Known gaps',
      body: (
        <p>
          Still to be checked against a test app: what the duration means for pay-as-you-go offers, the 10-promotional-offer limit, and free-trial and
          win-back price details on create. Confirmed with PricingKit&apos;s own writes on a test app: inline price IDs for promotional offer creates; a
          promotional offer price update replaces the whole price list; a create that answered a transient 500 having created nothing was created once
          on resume; and the confirm gate, idempotent re-apply, and undo of a re-price and of a create.
        </p>
      ),
    },
  ],
};

export const googlePlayOffers: DocPage = {
  slug: 'google-play-offers',
  title: 'Google Play offers',
  description:
    'A Play offer belongs to one base plan and is found by its offer ID. PricingKit lists, plans, applies, resumes and undoes them from the command line, and edits, activates and deactivates existing ones in the web app.',
  sections: [
    {
      id: 'what-an-offer-is',
      title: 'What an offer is',
      body: (
        <>
          <p>An offer has one or two phases, each priced per region with one of:</p>
          <ul>
            <li>
              Play&apos;s relative discount (<code>&quot;0.5&quot;</code> = 50% off), which follows the base price by itself;
            </li>
            <li>an absolute discount, a fixed price, or free.</li>
          </ul>
          <p>
            Its eligibility is a new-customer rule (&quot;never had any subscription in the app&quot; / &quot;never had this subscription&quot;), an
            upgrade rule, or none (developer-determined: the app decides who sees it). Tags (<code>offerTags</code>) are passed to the app by the billing
            library, for example for RevenueCat (<code>rc-customer-center</code>, <code>rc-ignore-offer</code>).
          </p>
          <p>
            An offer may also have a start and an end time (<code>startTime</code> / <code>endTime</code>): after its end time the offer is no longer
            available, whatever its state. PricingKit reads them, keeps them when a plan doesn&apos;t mention them, and sets, changes or clears them
            from an offer plan spec or with <code>pricingkit offer schedule</code> (see <DocLink to="google-play-offers#start-and-end-times">Start
            and end times</DocLink>).
          </p>
          <p>
            The web app lists a subscription&apos;s Play offers on its page: state, start and end dates (an offer past its end time is marked Ended),
            eligibility, tags, phases and every region&apos;s price (see <DocLink to="google-play-offers#in-the-web-app">In the web app</DocLink>).{' '}
            <code>pricingkit offers</code> prints the same, with the times as Play returns them and &quot;(ended)&quot; once the end time has passed.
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
            Each offer on a Google Play subscription&apos;s page has <strong>Edit</strong> and <strong>Activate</strong> (drafts and inactive offers)
            or <strong>Deactivate</strong> (active offers). An offer PricingKit can&apos;t read exactly (it shows the problem) stays view-only: change
            it in Play Console. Creating offers and deleting drafts are command-line only.
          </p>
          <p>Edit can change:</p>
          <ul>
            <li>
              <strong>Prices, phase by phase:</strong> keep them, a percent of the base price over the phase (made a valid price with Play&apos;s own
              price conversion), a fixed price per region, an index strategy from one region&apos;s price (see{' '}
              <DocLink to="apple-offers#pricing-by-strategy">Pricing by strategy</DocLink>), a percent off (Play&apos;s relative discount), or an amount
              off per region. Percent and fixed prices take an optional rounding (nearest .99, round up). A free phase (a free trial) stays free. A per-region table starts empty and shows each region&apos;s current price beside its field; type a value only where it should change (in the region&apos;s billing currency), and an empty field keeps that region&apos;s price.
            </li>
            <li>
              <strong>Regions:</strong> add regions of the base plan the offer doesn&apos;t have yet; every phase needs a price for them. Regions are
              never removed.
            </li>
            <li>
              <strong>Tags:</strong> removing a tag the offer has needs the &quot;Remove tags&quot; box ticked, since tags tell the app how to treat
              the offer.
            </li>
            <li>
              <strong>Eligibility</strong> (developer-determined, new customer acquisition, upgrade) and the <strong>start and end time</strong> (UTC,
              RFC 3339; empty clears it).
            </li>
          </ul>
          <p>
            The offer&apos;s phases themselves (how many, their durations and recurrences) can&apos;t change: create a new offer for other phases.
          </p>
          <p>
            <strong>Preview</strong> plans the change on the server (reads only) and shows every region priced: base price, base price over the
            phase, offer price (marked ≈ for discounts, which Play works out itself), discount and warnings: a price raised to Google Play&apos;s
            minimum in that country, one above its maximum, one not below the base price (the highest Play price below it is used), and a region
            Play now bills in another currency (converted). No region is skipped for these; a region that can&apos;t be priced at all (no base price, no
            exchange rate) keeps its current price and is listed. <strong>Review and apply</strong> shows each region&apos;s offer price before and
            after, then applies the plan with its hash. Google Play is read again first: if the offer changed since the preview, nothing is written.
          </p>
          <p>
            The web app keeps nothing and can&apos;t resume or undo, so download the plan (<code>&lt;plan&gt;.json</code>) and, after applying, the run
            log (<code>&lt;plan&gt;.run.json</code>). With them (and a Google Play service account in the environment) the command line can:
          </p>
          <ul>
            <li>
              resume an incomplete run: <code>pricingkit apply &lt;plan&gt;.json --confirm &lt;hash&gt; --resume &lt;plan&gt;.run.json</code>
            </li>
            <li>
              undo it: <code>pricingkit undo &lt;plan&gt;.json &lt;plan&gt;.run.json</code> writes <code>&lt;plan&gt;.undo.json</code>; review it, then{' '}
              <code>pricingkit apply &lt;plan&gt;.undo.json --confirm &lt;its hash&gt;</code>
            </li>
          </ul>
          <Callout>
            Whether Google Play accepts changing an active offer&apos;s eligibility, tags or start and end time isn&apos;t confirmed yet; if it
            doesn&apos;t, its refusal is shown in the run result and nothing else changes.
          </Callout>
        </>
      ),
    },
    {
      id: 'planning-offers',
      title: 'Planning offers',
      body: (
        <>
          <p>Use an offer plan spec for a <code>packageName</code> app. Eligibility is always spelled out: PricingKit never assumes one.</p>
          <CodeBlock
            example
            lang="json"
            code={`{
  "kind": "pricingkit.offerPlanSpec", "schemaVersion": 1, "app": { "packageName": "com.example.app" },
  "offers": [
    {
      "id": "annual-half-off", "kind": "play.offer",
      "productRef": { "platform": "google", "type": "subscription", "productId": "com.example.pro", "basePlanId": "annual" },
      "mode": "PAY_UP_FRONT", "duration": "P1Y", "territories": "all", "syncWithBase": false,
      "pricing": { "type": "play.relativeDiscount", "fraction": "0.5" },
      "eligibility": { "type": "play.targeting", "rule": { "type": "developerDetermined" } },
      "tags": ["rc-customer-center", "rc-ignore-offer"]
    },
    {
      "id": "new-customer-trial", "kind": "play.offer",
      "productRef": { "platform": "google", "type": "subscription", "productId": "com.example.pro", "basePlanId": "annual" },
      "mode": "FREE_TRIAL", "duration": "P1W", "territories": "all", "syncWithBase": false,
      "pricing": { "type": "free" },
      "eligibility": { "type": "play.targeting", "rule": { "type": "acquisition", "scope": "anySubscriptionInApp" } }
    }
  ]
}`}
          />
          <CodeBlock
            example
            lang="bash"
            code={`export GOOGLE_APPLICATION_CREDENTIALS=~/keys/service-account.json
pricingkit offers --package-name com.example.app --subscription com.example.pro [--base-plan annual]
pricingkit plan --spec play-offers.json --out play-plan.json
pricingkit apply play-plan.json --confirm <hash>`}
          />
        </>
      ),
    },
    {
      id: 'start-and-end-times',
      title: 'Start and end times',
      body: (
        <>
          <p>
            A <code>play.offer</code> entry in an offer plan spec takes optional <code>startTime</code> and <code>endTime</code>: RFC 3339
            timestamps in UTC (<code>Z</code>) or with an offset, in JSON or YAML. Left out, the offer keeps what Play has (a new offer gets none);{' '}
            <code>null</code> clears it. A plan is refused (<code>INVALID_SCHEDULE</code>) when the end isn&apos;t after the start, or when it sets
            an end time that has already passed when the plan is made.
          </p>
          <CodeBlock example lang="json" code={`"startTime": "2027-01-01T00:00:00Z", "endTime": "2027-01-31T00:00:00Z"`} />
          <p>
            To change only the times of an existing offer, <code>pricingkit offer schedule</code> writes a one-op plan (<code>none</code> clears a
            time; a time left out is kept). Apply it like any plan, with <code>--confirm</code>; it needs no force flag because undo restores the
            earlier times (or clears one the plan added).
          </p>
          <CodeBlock
            example
            lang="bash"
            code={`pricingkit offer schedule --package-name com.example.app --subscription com.example.pro --base-plan annual \\
  --offer spring-sale --end-time 2027-01-31T00:00:00Z
pricingkit apply pricingkit-plan.json --confirm <hash>`}
          />
          <p>
            A time change is a patch naming <code>startTime</code> / <code>endTime</code> in its update mask, alone or with price changes; a patch
            that doesn&apos;t change them leaves them as they are. The plan preview, <code>pricingkit diff</code> and the <code>apply</code> summary
            show each change, for example <code>endTime: none -&gt; 2027-01-31T00:00:00Z</code>. The plan&apos;s hash covers the times.
          </p>
          <Callout tone="warn" title="Not yet confirmed on a Play test app:">
            whether Play accepts changing the start or end time of an active offer, a start time in the past, and clearing a time by naming it in the
            update mask without a value, and whether Play switches an offer to inactive once its end time has passed.
          </Callout>
        </>
      ),
    },
    {
      id: 'spec-fields',
      title: 'Spec fields',
      body: (
        <ul>
          <li>
            <strong>One phase per spec offer.</strong> <code>PAY_UP_FRONT</code> is one recurrence of <code>duration</code>,{' '}
            <code>PAY_AS_YOU_GO</code> is <code>periods</code> recurrences, <code>FREE_TRIAL</code> is free. Existing two-phase offers are read, listed
            and kept in step, but a spec creates single-phase offers only.
          </li>
          <li>
            <strong>Pricing:</strong> <code>play.relativeDiscount</code>, <code>play.absoluteDiscount</code> (<code>amounts</code> per region, in its
            currency), <code>fixed</code> (<code>prices</code> per region) or <code>percentOfCurrent</code> (each region&apos;s own base price times the
            percent, made a valid price by Play&apos;s own price conversion and written as a fixed price). <code>basis</code> and <code>snap</code> are
            still required. With <code>basis</code> <code>totalOverDuration</code> the price is prorated over the phase (phase duration / billing
            period: a 1-month phase on a yearly base plan at 120 and 50% is 5); with <code>perPeriod</code> it isn&apos;t (60). A phase in weeks on a
            base plan in months, or the reverse, needs <code>perPeriod</code>. <code>snap</code> has no effect on Play (it has no price ladder).
            Fixed prices, <code>percentOfCurrent</code> results and the price an absolute discount leaves are checked against{' '}
            <DocLink to="plans#google-play-price-ranges">Google Play&apos;s price ranges</DocLink>: below a country&apos;s minimum they are raised to
            it (an absolute discount takes less off), with a warning. A fixed price or <code>percentOfCurrent</code> result that isn&apos;t below the
            base price over the phase takes the highest Play price below it instead (one cent, or the currency&apos;s smallest unit, under it, and at
            least the country&apos;s minimum), with a warning naming the price asked for and the price used. If no such price exists, the price is
            written as it is, with a warning that Play may refuse it. The region isn&apos;t skipped.
          </li>
          <li>
            <strong>Eligibility:</strong> <code>{'{ "type": "developerDetermined" }'}</code>,{' '}
            <code>{'{ "type": "acquisition", "scope": "anySubscriptionInApp" | "thisSubscription" }'}</code> or{' '}
            <code>{'{ "type": "upgrade", "scope": "thisSubscription" | { "specificSubscriptionInApp": "<product id>" }, "billingPeriodDuration"?, "oncePerUser"? }'}</code>.
          </li>
          <li>
            <strong>Regions:</strong> <code>&quot;all&quot;</code> is every region of the base plan. The offer is open to new subscribers where the base
            plan is, and not in locations Play launches later.
          </li>
          <li>
            <strong>State:</strong> a created offer is activated (<code>{'"play": { "state": "DRAFT" }'}</code> leaves it a draft). A planned offer
            that already matches and is a draft or inactive is activated.
          </li>
        </ul>
      ),
    },
    {
      id: 'changes-and-checks',
      title: 'Changes and checks',
      body: (
        <ul>
          <li>
            An existing offer is patched (prices, eligibility, tags); regions the spec leaves out keep their price. Changing its phase durations or
            recurrences is refused: create a new offer ID.
          </li>
          <li>
            The preview and <code>pricingkit diff</code> show state, eligibility and tags before and after, and the plan warns by name (&quot;removes
            tag rc-ignore-offer&quot;). A spec that leaves out a tag the offer has is refused (<code>TAG_REMOVAL</code>) unless it sets{' '}
            <code>{'"play": { "allowTagRemoval": true }'}</code>.
          </li>
          <li>
            Relative discounts are the share taken off, as the Android Publisher reference describes them. Until that is confirmed on a test app, the
            plan warns for any fraction other than 0.5.
          </li>
          <li>
            Percent-of-current regions where Play&apos;s price is further from the target than <code>play.deviationThreshold</code> (default{' '}
            <code>&quot;0.05&quot;</code>) are still priced at Play&apos;s price, with a plan warning naming the region, the target and how far off
            it is; the threshold never leaves a region out. Fixed prices and amounts off may not have more
            decimals than the region&apos;s currency.
          </li>
          <li>
            Anything Play returns that PricingKit can&apos;t hold exactly (an unknown field, a region priced two ways, a phase that misses a region) is
            shown as a problem, and such an offer is never written to.
          </li>
        </ul>
      ),
    },
    {
      id: 'applying-and-undo',
      title: 'Applying and undo',
      body: (
        <>
          <ul>
            <li>
              The same safety as App Store offers: the plan&apos;s hash, offers found by offer ID so a create that took effect is never sent twice,
              resume, undo, and every request within the budget.
            </li>
            <li>
              Creates and activations are retried on 429 only, never after a 5xx or a timeout; a failed create counts as &quot;may have applied&quot;
              and the next read or a resume decides. One whose activation failed resumes with the activation alone.
            </li>
            <li>
              Undo deactivates a created (active) offer, never deletes it (Play deletes drafts only); deletes a draft the run created but couldn&apos;t
              activate; reverses patches; and lists an activation that got no answer as not reversible.
            </li>
            <li>
              Deleting a draft offer needs <code>--force-delete</code>: it is irreversible. A plan for another package is refused with{' '}
              <code>APP_MISMATCH</code> before anything is read, and every base plan is checked to be one of the app&apos;s.
            </li>
          </ul>
          <Callout tone="warn" title="Not yet confirmed on a Play test app:">
            the answer to a duplicate offer ID, which state changes Play allows, how a developer-determined offer reads back, the regions version taken
            from Play&apos;s price conversion, patching an active offer&apos;s eligibility or tags, and Play&apos;s rounding of discounted prices
            (previews show estimates).
          </Callout>
        </>
      ),
    },
  ],
};

export const offersInStep: DocPage = {
  slug: 'offers-in-step',
  title: 'Keeping offers in step',
  description:
    'Offer prices are absolute: when a base price changes, an offer priced at “50% of each territory’s price” no longer is. A rules file in your repository says which offers follow which rule, and sync plans re-price them.',
  sections: [
    {
      id: 'rules-files',
      title: 'Rules files',
      body: (
        <>
          <p>The stores don&apos;t record an offer&apos;s rule, so you keep the rules in a file next to your code:</p>
          <CodeBlock
            example
            lang="json"
            code={`{
  "kind": "pricingkit.offerRules", "schemaVersion": 1, "app": { "bundleId": "com.example.app" },
  "offers": [{
    "product": { "platform": "apple", "type": "subscription", "id": "1234567890" },
    "kind": "apple.promo", "key": "example_annual_50",
    "pricing": { "type": "percentOfCurrent", "percent": "50", "basis": "totalOverDuration", "snap": "nearest" },
    "syncWithBase": true
  }]
}`}
          />
          <ul>
            <li>
              <code>key</code> is the offer&apos;s key as <code>pricingkit offers</code> lists it (promotional offer code, offer code name, win-back
              offer ID, or an introductory offer&apos;s key) or its store ID. <code>basis</code> may be left out: pay-up-front offers then use{' '}
              <code>totalOverDuration</code>, others <code>perPeriod</code>.
            </li>
            <li>
              Optional: <code>territories</code> (default: all of the offer&apos;s) and <code>deviationThreshold</code> (default{' '}
              <code>&quot;0.05&quot;</code>; a warning threshold: a region further from its target is still synced, with a warning).
            </li>
            <li>
              <code>syncWithBase: false</code> keeps an offer out of sync plans.
            </li>
          </ul>
        </>
      ),
    },
    {
      id: 'sync-plans',
      title: 'Sync plans',
      body: (
        <>
          <CodeBlock
            example
            lang="bash"
            code={`pricingkit plan --rules offer-rules.json --out sync.json                     # against today's base prices
pricingkit plan --spec pricing.json --rules offer-rules.json --out plan.json # base prices and offers in one plan`}
          />
          <p>
            <code>plan --rules</code> re-derives every <code>syncWithBase</code> offer against the current base prices and plans{' '}
            <code>updateOfferPrices</code> for the ones out of step, for example right after base prices changed.{' '}
            <strong>
              Every synced offer is in step only when the plan has no ops, no manual actions and no skipped territories or regions other than{' '}
              <code>ALREADY_AT_TARGET</code>.
            </strong>{' '}
            Anything else shows in the plan and in <code>pricingkit plan</code>&apos;s exit code:
          </p>
          <ul>
            <li>
              An offer that needs new prices but can&apos;t be re-priced (an offer code, a win-back or introductory offer, or one held for a scheduled
              base price) is a manual action, not an op: the plan can have no ops and <code>pricingkit plan</code> exits 2 (see{' '}
              <DocLink to="offers-in-step#manual-actions">Needs manual action</DocLink>). So is an App Store territory or Google Play region the rule
              can&apos;t price (no readable base price, no price point or Play price for the target, price points in another currency, a Play
              amount off the base no longer covers): it keeps its offer price, is listed as skipped with the reason, and as a <code>RULE_NOT_APPLICABLE</code> manual
              action naming it.
            </li>
            <li>
              A Google Play region whose price is further from the target than the rule&apos;s <code>deviationThreshold</code> is still synced to
              Play&apos;s price, with a plan warning; it doesn&apos;t change the exit code.
            </li>
          </ul>
          <p>
            With a base-price spec, one plan holds the base-price ops, then offer ops re-derived against the prices that plan sets (not today&apos;s).
            Each offer op lists the base ops of its product it depends on:
          </p>
          <ul>
            <li>
              Every base-price op is applied before any offer op. If a base op an offer op depends on fails (or the price moved since planning), the
              offer op fails with <code>BASE_NOT_APPLIED</code> and nothing is sent for it; a resume applies it once the base ops are done.
            </li>
            <li>
              Undo goes the other way round: offers revert first, and a base price is never reverted under an offer still priced from the new one (
              <code>OFFER_NOT_APPLIED</code>).
            </li>
            <li>Sync only changes prices of territories the offer already has. A territory the rule can&apos;t price keeps its offer price and is listed.</li>
          </ul>
          <p>
            A combined plan changes base prices, so <code>pricingkit apply</code> needs <code>--allow-base-prices</code> for it (see{' '}
            <DocLink to="plans#base-prices-from-the-cli">Base prices from the CLI</DocLink>).
          </p>
        </>
      ),
    },
    {
      id: 'manual-actions',
      title: 'Needs manual action',
      body: (
        <p>
          Only promotional offers (and Play offers) can be re-priced. Offer codes, win-back offers and introductory offers whose prices no longer match
          are listed under &quot;Needs manual action&quot; (<code>manualActions</code> in the plan) with what to do, such as &quot;create a new offer
          code at the new prices and deactivate this one&quot;. PricingKit never deletes or re-creates an offer by itself. Missing offers, unreadable
          ones and rules on free trials are listed there too, and <code>pricingkit diff</code> shows them after the base prices and offers.
        </p>
      ),
    },
    {
      id: 'scheduled-base-prices',
      title: 'Scheduled base prices',
      body: (
        <p>
          An offer&apos;s new prices apply as soon as the plan is applied, so re-deriving an offer against a base price that starts in June would charge
          the June-based offer price from today. By default sync <strong>holds</strong> those territories: they keep their offer price and are named in
          a <code>BASE_SCHEDULED</code> manual action saying to sync again on or after the date. The offer&apos;s other territories are still re-priced
          in the same plan. <code>--scheduled-base now</code> re-derives them against the scheduled prices anyway, with a warning. A base price already
          scheduled in the store is warned about too.
        </p>
      ),
    },
    {
      id: 'google-play-rules',
      title: 'Google Play rules',
      body: (
        <>
          <p>
            A rules file for a <code>packageName</code> app lists <code>play.offer</code> rules: <code>product</code> is the base plan and{' '}
            <code>key</code> the offer ID. <code>phase</code> (1 or 2) says which phase of a two-phase offer the rule prices (default: the only one
            that isn&apos;t free).
          </p>
          <DocTable
            caption="Play rule pricing"
            head={[<code key="k">pricing</code>, 'What sync does']}
            rows={[
              [<code key="k">play.relativeDiscount</code>, 'Follows the base price by itself: listed as "follows base automatically"; patched only if the store’s fraction differs from the rule.'],
              [<code key="k">percentOfCurrent</code>, 'Fixed prices go out of step when a base price changes: re-derived against the new base prices (about one Play request per region) and patched.'],
              [<code key="k">strategy</code>, 'Priced from the strategy again (made Play prices by Play’s own conversion, about one request per region), checked against the base prices, and patched when it differs.'],
              [
                <>
                  <code>fixed</code>, <code>play.absoluteDiscount</code>
                </>,
                'Patched back to the rule. A fixed price no longer below the base price takes the highest Play price below it, with a warning; an amount off the base no longer covers is left and listed. An absolute discount keeps the same amount off a new base price.',
              ],
            ]}
          />
          <p>
            Play has no scheduled base prices, so <code>--scheduled-base</code> doesn&apos;t apply.
          </p>
        </>
      ),
    },
  ],
};

export const inAppPurchaseOffers: DocPage = {
  slug: 'in-app-purchase-offers',
  title: 'Offers on in-app purchases',
  description:
    'Google Play one-time product offers and App Store in-app purchase offer codes: listed, planned, applied, resumed and undone like subscription offers, from the command line, agents and the web app.',
  sections: [
    {
      id: 'what-is-covered',
      title: 'What is covered',
      body: (
        <>
          <ul>
            <li>
              <strong>Google Play one-time products:</strong> discounted offers on the product&apos;s first purchase option, found by offer ID. Each
              region gets an amount off, a percentage off, or the purchase option&apos;s own price; state (draft, active, inactive), tags, start and end
              time and a redemption limit (1 to 50, or unlimited).
            </li>
            <li>
              <strong>App Store in-app purchases:</strong> the offer code itself (its name, who can redeem it, whether it is active) and its price in each
              territory, one of the in-app purchase&apos;s own price points. PricingKit never creates custom or one-time-use code batches and never reads
              or shows redeemable code values: make the codes in App Store Connect.
            </li>
          </ul>
          <p>
            The product is found in the signed-in app&apos;s own list (App Store: by product ID; Google Play: in the package), so another app&apos;s
            product is never read or written. An offer PricingKit can&apos;t read exactly (an unknown field, a territory priced twice, a price without a
            price point) is never written: plans refuse it and the web app shows it view-only.
          </p>
        </>
      ),
    },
    {
      id: 'pricing',
      title: 'Pricing',
      body: (
        <>
          <p>
            In-app offers price one purchase, so <code>percentOfCurrent</code> takes no basis other than <code>perPeriod</code>, and there is no free
            offer. Each territory is priced from its own current price; nothing is skipped for a price range or a billing currency: it is priced and
            the plan warns.
          </p>
          <DocTable
            head={['Pricing', 'Google Play', 'App Store']}
            rows={[
              [
                <code key="p">percentOfCurrent</code>,
                'Current price x percent, rounded to the currency (snap floor, ceil or nearest), sent as the exact amount off (current minus target)',
                'Current price x percent, snapped to the in-app purchase’s price points in that territory',
              ],
              [<code key="f">fixed</code>, 'The price per region, sent as the exact amount off', 'The nearest price point per territory'],
              [
                <code key="s">strategy</code>,
                'The index strategy’s price per region (from one territory’s offer price), sent as the exact amount off',
                'The index strategy’s price per territory, snapped to the in-app purchase’s price points',
              ],
              [<code key="r">play.relativeDiscount</code>, 'Sent as given (fraction taken off; Play rounds the result)', 'Refused'],
              [<code key="a">play.absoluteDiscount</code>, 'Sent as given (amount off per region)', 'Refused'],
            ]}
          />
          <p>
            Google Play: an offer price below the region&apos;s Play minimum is raised to it (warning <code>RAISED_TO_STORE_MINIMUM</code>), one above
            the maximum is sent with a warning (<code>ABOVE_STORE_MAXIMUM</code>), and a target not below the current price takes one minor unit under
            it, or the purchase option&apos;s own price with a warning when there is no room (<code>NOT_BELOW_CURRENT</code>). A region Play now bills
            in another currency is converted first, with a warning naming the rate: its current price, and a <code>fixed</code> price or{' '}
            <code>play.absoluteDiscount</code> amount, which is read in the old currency (<code>CURRENCY_CONVERTED</code>); an existing offer that
            still prices a region in its old currency can&apos;t be changed (<code>REGION_CURRENCY_CHANGED</code>). Re-pricing an existing offer keeps
            each region&apos;s availability; only added regions are made available. A <code>play.relativeDiscount</code> fraction has at most 4
            decimal places. Every op must be on the product&apos;s first purchase option. <code>strategy</code> pricing works as for subscription
            offers (<DocLink to="apple-offers#pricing-by-strategy">Pricing by strategy</DocLink>); its <code>base.amount</code> is the offer price
            itself. <code>percentOfCurrent</code> and <code>fixed</code> take the optional <code>rounding</code> too. App Store: a price that isn&apos;t below the current price takes the highest
            price point below it (<code>NOT_BELOW_CURRENT</code>); a <code>floor</code> or <code>ceil</code> snap with no point on its side uses the
            nearest one (<code>NEAREST_PRICE_POINT</code>).
          </p>
        </>
      ),
    },
    {
      id: 'offer-plan-specs',
      title: 'Offer plan specs',
      body: (
        <>
          <p>
            List in-app offers under <code>inAppOffers</code> in a <code>pricingkit.offerPlanSpec</code> (subscription offers stay under{' '}
            <code>offers</code>; a spec may have either or both). <code>product</code> is the product ID; keys are unique per kind and product.
          </p>
          <CodeBlock
            example
            lang="json"
            code={`{
  "kind": "pricingkit.offerPlanSpec", "schemaVersion": 1, "app": { "packageName": "com.example.app" },
  "inAppOffers": [{
    "id": "spring-sale", "kind": "play.oneTimeOffer", "product": "coins_100", "territories": "all",
    "pricing": { "type": "percentOfCurrent", "percent": "75", "basis": "perPeriod", "snap": "floor" },
    "play": { "state": "ACTIVE", "endTime": "2027-01-31T00:00:00Z", "redemptionLimit": 1, "tags": ["spring"] }
  }]
}`}
          />
          <CodeBlock
            example
            lang="json"
            code={`{
  "kind": "pricingkit.offerPlanSpec", "schemaVersion": 1, "app": { "bundleId": "com.example.app" },
  "inAppOffers": [{
    "id": "Spring sale", "kind": "apple.iapOfferCode", "product": "com.example.app.coins100",
    "pricing": { "type": "percentOfCurrent", "percent": "50", "basis": "perPeriod" },
    "apple": { "eligibilities": ["NON_SPENDER", "CHURNED_SPENDER"] }
  }]
}`}
          />
          <p>
            <code>play</code> takes <code>state</code> (<code>ACTIVE</code> by default, or <code>DRAFT</code>), <code>tags</code> (removing one needs{' '}
            <code>allowTagRemoval</code>), <code>startTime</code> / <code>endTime</code> (RFC 3339; left out keeps the offer&apos;s, <code>null</code>{' '}
            clears it), <code>redemptionLimit</code> (1 to 50, <code>null</code> = unlimited) and <code>regionsVersion</code> (Play&apos;s current one
            by default). <code>apple.eligibilities</code> is required: <code>NON_SPENDER</code>, <code>ACTIVE_SPENDER</code>,{' '}
            <code>CHURNED_SPENDER</code>.
          </p>
          <p>
            Against an existing offer, a Google Play plan updates its regions (new regions are added, none removed), tags, times and redemption limit,
            or activates a draft or inactive one; an App Store offer code&apos;s prices can&apos;t change after it is created (
            <code>PRICES_IMMUTABLE</code>), so a plan only creates or activates it.
          </p>
        </>
      ),
    },
    {
      id: 'command-line',
      title: 'Command line',
      body: (
        <>
          <CodeBlock
            example
            lang="bash"
            code={`pricingkit offers --package-name com.example.app --in-app coins_100
pricingkit plan --spec inapp-offers.json --out inapp-plan.json
pricingkit diff inapp-plan.json
pricingkit apply inapp-plan.json --confirm <hash from diff>
pricingkit offer deactivate --bundle-id com.example.app --in-app com.example.app.coins100 --offer "Spring sale"`}
          />
          <p>
            <code>offer deactivate</code> / <code>activate</code> work for both stores; <code>offer delete</code> deletes a Google Play draft offer only
            (irreversible: applying needs <code>--force-delete</code>). App Store offer codes can&apos;t be deleted through Apple&apos;s API, so the
            undo of an offer code create deactivates it; the undo of an active Google Play create deactivates it too, and of a draft deletes it. The
            MCP <code>offers</code> tool takes <code>inApp</code>; there is still no apply tool.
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
            A Google Play one-time product&apos;s page has an Offers card, an App Store in-app purchase&apos;s page an Offer codes card: each offer&apos;s
            state and prices, Deactivate or Activate on readable offers, and New offer / New offer code, priced at a percentage of the current price in
            every territory, a fixed price per territory or an index strategy, with rounding (the same picker as the App Store promotional offer
            dialog; Google Play: optional end time, redemption limit, or as a draft; App Store: who can redeem it). Each previews every territory
            (current price, offer price, amount off on Google Play, warnings, and for a strategy the multiplier, its source and PPP fills), then the
            review and apply with the plan&apos;s hash; nothing is sent if the offer changed since the preview. Download the plan and run log: the
            command line resumes and undoes the run. Play&apos;s own discounts, tags and deleting a draft are command-line only.
          </p>
          <p>
            Routes: <code>GET /api/products/[sku]/offers</code>, <code>POST /api/products/[sku]/offers/plan</code> (reads only) and{' '}
            <code>POST /api/products/[sku]/offers/apply</code> for Google Play; <code>/api/apple/products/[id]/offers</code> with the same three for the
            App Store (<code>[id]</code> is the product ID). Apply takes only creates, updates, activations and deactivations of this product&apos;s
            offers, never a delete.
          </p>
        </>
      ),
    },
    {
      id: 'known-gaps',
      title: 'Known gaps',
      body: (
        <p>
          Not yet confirmed on a test app. App Store: inline price IDs on an in-app purchase offer code create; whether a new code starts active; whether
          names must be unique per in-app purchase; reactivating a deactivated code. Google Play: that a create (<code>batchUpdate</code> with{' '}
          <code>allowMissing</code>) makes a draft, and what it does to an existing offer ID (PricingKit reads the offers again just before a create
          and sends nothing if one with that ID appeared); which states activate and deactivate accept; the redemption limit; that the amount off is taken from
          the purchase option&apos;s price; and that Play&apos;s current regions version is accepted.
        </p>
      ),
    },
  ],
};
