# Contributing to PricingKit

Thanks for helping out. PricingKit edits real prices on real store accounts, so the bar for
correctness is high and the rules below about tests and store access are strict.

## Setup

1. Install Node 22 or later (`.nvmrc` pins 22.23.3; `nvm use` picks it up).
2. Install dependencies:

   ```bash
   npm ci
   ```

3. Start the dev server:

   ```bash
   npm run dev
   ```

   Open http://localhost:3000. No configuration is needed: store keys stay in the browser,
   and the server has no secret of its own. For live exchange rates, add to `.env.local`:

   ```env
   OPEN_EXCHANGE_RATES_APP_ID=<optional, for live exchange rates>
   ```

   Never expose a dev server to a network.

You do not need store credentials to work on most of the app: the Index Checker
(`/index-checker`), the pricing indexes and the export transforms all run without signing in.
If you test against a store, use a test app and an API key with the least permissions you
need. Never commit credentials (`.gitignore` already excludes `AuthKey*.p8`, common
service-account JSON names and `.env*`, but check `git status` before you commit).

## Checks

Run all three before opening a pull request. CI (`.github/workflows/ci.yml`) runs the same
commands on Node 22 for every pull request, and all three must pass.

```bash
npm test            # Vitest, all tests
npm run typecheck   # tsc --noEmit
npm run lint        # ESLint
```

Run a single file with `npm test -- src/lib/google-play/__tests__/currency.test.ts`, or use
`npm run test:watch` while working.

## Testing conventions

- **Location.** Tests live next to the code in a `__tests__` folder and end in `.test.ts`, for
  example `src/lib/export/__tests__/csv.test.ts` or
  `src/app/api/export/__tests__/route.test.ts`. `vitest.config.ts` only includes
  `src/**/__tests__/**/*.test.ts`, so tests anywhere else do not run.
- **Never hit a live store.** No test may call the Google Play Developer API, App Store
  Connect, or any other network service, and no test may read credentials from disk.
  - For client-level tests, stub `fetch` with `vi.stubGlobal('fetch', vi.fn(...))` and return
    `Response` objects. Restore it in `afterEach` (`vi.unstubAllGlobals()`).
  - For route and higher-level tests, mock the store modules with `vi.mock(...)` (see
    `src/app/api/export/__tests__/route.test.ts`). Provide only the functions the code under
    test should call, so an unexpected write call fails.
  - If a test needs to sign a JWT, generate a throwaway key with `crypto.subtle.generateKey`
    in the test. Use placeholder identifiers such as `com.example.app`, never real app,
    bundle or product IDs.
- **Resetting mocks.** Use a block body: `beforeEach(() => { mock.mockReset(); })`. vitest runs
  a function returned from `beforeEach` as a teardown, so the arrow-expression form calls the mock
  again after each test.
- **Plans and the executor.** Test against the in-memory `FakeStore` in
  `src/lib/pricing/__tests__/fixtures/` or the fake App Store Connect in
  `src/lib/adapters/__tests__/fake-apple.ts`, never a real store.
- **Timers.** Retry and backoff code waits between attempts. Use `vi.useFakeTimers()` and/or
  pass a small `retry` option (e.g. `{ retry: { maxAttempts: 2 } }`) so tests stay fast.
- **What to cover.** Pricing maths (`currency.ts`, conversion indexes), anything that builds a
  store write request, and error mapping. A change to what PricingKit sends to a store should
  come with a test that asserts the exact request body.

## Code guidelines

- Match the surrounding style, naming and comment density. `CLAUDE.md` describes the
  architecture and the project's rules in more detail.
- Store errors go through `ApiError` (`src/lib/utils/api-error.ts`); use `toApiError()` for
  unknown errors instead of `String(err)`.
- Store HTTP calls go through `googlePlayFetch` or `appleApiRequest`, which handle retries,
  `Retry-After` and the optional `RequestBudget`. Don't call the store APIs with `fetch`
  directly.
- Keep store writes minimal: change only what the user asked for, send everything else back
  as fetched, and surface the store's own error rather than guessing. Never add writes to
  read-only paths (connecting, app switching, export).
- Code must work both self-hosted (single user, Node or Workers) and on a shared hosted
  instance: no per-user state in module-level variables, nothing written to disk that the app
  relies on, and nothing a user sends (a token) cached for other users.
- The web server never handles a store key. Store routes get their token only through
  `requireAppleAuth` / `requireGoogleAuth` (`src/middleware/auth.ts`); browser code calls
  `/api` routes only through `apiFetch` (`src/lib/web`). Never log tokens or request headers.
  The route-guard test enforces most of this.
- Keep `src/lib/pricing` framework-free: no Next.js, React, web-app or network imports (a test
  checks the whole import graph). Amounts there are decimal strings, never JS numbers.
- Store helpers take an optional `RequestContext` (`{ budget }`) and pass it to every request.
- To add a pricing strategy, follow the touchpoint list in `CLAUDE.md`.

## Pull requests

- Keep each PR focused on one change. Separate refactors from behaviour changes.
- Use [Conventional Commits](https://www.conventionalcommits.org/) for commit messages
  (`fix(google-play): ...`, `feat(export): ...`, `docs: ...`, `test: ...`).
- Describe what changed, why, and how you tested it. For anything that writes to a store,
  say which test asserts the request and whether you also tried it on a test app.
- Add an entry under `## [Unreleased]` at the top of `CHANGELOG.md` (add that heading if it isn't there) for any user-visible behaviour change,
  with an upgrade note if self-hosters need to do something.
- Update the docs pages (`src/content/docs`), and `README.md` / `CLAUDE.md` where they cover
  it, when you change behaviour, commands, environment variables or architecture.
- Don't commit planning or design `.md` files (at the repo root or under `docs/`); put that in the PR description.
- Report security issues privately as described in `SECURITY.md`, not in a public issue or PR.

## Releases

PricingKit uses [Semantic Versioning](https://semver.org/): patch for fixes, minor for new features, major for breaking changes (anything self-hosters, scripts calling the API, plan files or the CLI must adapt to).

1. Move the `Unreleased` entries in `CHANGELOG.md` under `## [X.Y.Z] - YYYY-MM-DD`, and remove the `Unreleased` heading (it comes back with the next change). Check every entry before tagging: no keys, tokens, IDs from real accounts, personal details or internal tracker links (the changelog is published at `/docs/changelog` and in the GitHub release).
2. Set the same version in `package.json` (`npm pkg set version=X.Y.Z && npm install --package-lock-only`); `pricingkit --version` reads it.
3. Commit (`chore(release): vX.Y.Z`) on `main` once CI passes, then tag it: `git tag -a vX.Y.Z -m "PricingKit vX.Y.Z"`.
4. Push the commit and the tag, and create the GitHub release from the tag with that version's CHANGELOG section as its notes (upgrade notes first).

Pushing to `main` deploys pricing-kit.com, so release from `main` only.

## License

By contributing you agree that your contributions are licensed under the
[GPL-3.0-or-later](LICENSE) license that covers the project.
