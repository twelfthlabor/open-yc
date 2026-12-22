# Verification

Run on 2026-11-29, Windows 11, Node 24.11.1.

## Automated

| Command | Result |
|---|---|
| `npm test` | 205 passed, 0 failed (28 files: Stripe 16, Stripe Checkout 6, Slack 14, GitHub 12, GitHub files and commits 11, Resend 9, Notion 7, Airtable 7, Anthropic 6, Linear 5, PostHog 5, S3 6, Gmail 5, Google Drive 5, Jira 5, Clerk 5, Dropbox 3, PayPal 4, Lob 6, Okta 4, Shopify 7, QuickBooks 6, Kalshi 6, Modal 8 (over gRPC), Word 8, parity checker 5, exec proxy 6, control plane / hub / MCP / CLI / faults / replay / act 18) |
| `npm run typecheck` | clean |
| `npm run build` | dashboard built |
| `npm run build:lib`, then `node lib/cli.js --help` | compiles and runs |

The vendor tests use only the official clients: `stripe` 23.2.0 (API version 2026-11-18),
`@slack/web-api` 8.5.0, `@octokit/rest` 22.0.1 and `resend` (its `webhooks.verify` checks the
simulator's signatures) and `@notionhq/client` (queries, `collectPaginatedAPI`, `APIErrorCode`s),
and one official client for each of the other vendors. Most of these clients don't validate
response schemas, so "the SDK accepted it" proves little about shape on its own. The exceptions:
`jira.js` runs with `onSchemaMismatch: "throw"`, Lob's SDK checks id and URL formats, and GitHub
responses are checked against GitHub's published spec by `understudy parity`. What the tests prove:
the SDKs' request encoding reaches the right routes; their typed errors map correctly
(`StripeCardError`, `StripeIdempotencyError`, `StripeRateLimitError`, Slack `PlatformError` and
`RateLimitedError`, Octokit `RequestError` statuses); auto-pagination works (`for await` on Stripe
lists, `octokit.paginate`); webhook signatures verify (`stripe.webhooks.constructEvent`, and
recomputed Slack and GitHub HMACs); and the specific fields each test asserts have the expected
values.

## By hand

1. **Dashboard.** Ran `node src/cli.ts run`, generated traffic with `scripts/demo-traffic.mjs` (a
   payment, a partial refund, a typo'd parameter, an injected 429, a Slack post), and opened
   http://127.0.0.1:4010 in Chrome. The calls list showed the 429 tagged as injected, with the
   rule that fired and Stripe's error body. Pressing **+31 days** renewed the two scenario
   subscriptions: the State tab went from 5 to 7 charges, and the Events tab listed the invoice and
   charge events. A snapshot, then more traffic, then **What changed** showed the created records
   per table.
   On 2026-12-22 the vendor views were driven in Chromium at 1440 and 390 px, light and dark: a
   reply in a direct message, files on two branches, a pull request's diff and its merge, a
   checkout declined, then paid and returned to `success_url`. No console errors, no sideways
   scrolling, and no axe findings (WCAG A and AA, best practice).
2. **A test case.** `understudy check examples/refund-case.json` after one demo run: 5 of 5
   passed, exit 0. After resetting and running the demo twice: 3 of 5 failed (two refunds, two new
   payments), exit 1.
3. **A real agent over MCP.** A headless Claude Code session (Haiku) with only understudy's MCP
   server attached was asked to list simulators, snapshot Stripe, advance 31 days, count new
   invoices with `diff_state`, and check for at least 6 invoices. It answered 2 new invoices and a
   failed check (actual 4, expected at least 6). Both are correct for the `roastery` scenario.

4. **Vendor views.** In Chrome, with `run slack stripe github`: Ben's reply posted from the Slack
   thread pane reached `chat.postMessage` as Ben and appeared in the thread; a $5.00 refund from
   the Stripe payment drawer created `re_...` for that PaymentIntent and moved Refunds from $15 to
   $20 on Home; a comment from the GitHub conversation view returned 201. At 390 px no tab of the
   three simulators scrolls the page sideways (this also fixed a sideways scroll in the dashboard
   shell that the longer simulator list had caused).
5. **Whole-service faults from the dashboard.** Ticking "Revoke credentials" on the Faults tab made
   the next Stripe call return `api_key_expired`.

## Files written outside the project

- The Modal simulator writes one generated file, `node_modules/modal/dist/.understudy-defs-<version>.mjs`: a copy of the `modal` bundle that also exports its gRPC definitions, placed there so its imports resolve the same way. It is rebuilt if missing, and `npm ci` removes it.

## Requests that reached real services during development

Two requests reached real vendor APIs while building `understudy exec`, both carrying fake
test credentials, and both were rejected by the vendor (401) with nothing created:

- The Stripe Node SDK uses its own `https.Agent`, which ignores Node's proxy settings, so its
  first call went to api.stripe.com. `hook/preload.mjs` now routes such agents through the proxy,
  and the `exec` tests cover it.
- `googleapis-common` applies a client-wide `rootUrl` to normal calls but not to media uploads,
  so a Drive upload in the Drive tests went to www.googleapis.com. The tests now pass `rootUrl`
  per upload call, the README warns about it, and an `exec --strict` test checks that an
  unmodified upload lands on the simulator.

## Bugs found by verification and fixed

- A check `path` such as `/v1/refunds` was read as a regular expression with flags "refunds", so
  `understudy check` crashed. Paths are now prefixes, and regexes go in `path_regex`. Covered by
  a test.
- A reset kept the fault rules, so the first call after a reset could still be refused. A reset
  now clears them.
- Event sequence numbers kept counting from the scenario setup. They now start at 1 after a reset.

## CI

GitHub Actions run 46358406597 (2026-11-30) passed on all six jobs: Ubuntu, macOS and Windows, each
on Node 22 and Node 24 (`npm ci`, typecheck, 184 tests, dashboard build, library build, `--help`).
The first run failed at `npm ci` on every job: a lockfile written on Windows left out the
dependencies of rolldown's optional wasm32 binding, so `@emnapi/core` and `@emnapi/runtime` are now
pinned in `package.json`.

## Docker Compose

On 2026-11-30, with Docker 29.9.3: `docker compose up -d --build` built the image and the service
reported healthy 6 seconds after start. From the host, `node scripts/compose-check.mjs` found 23
simulators on the dashboard API, loaded the dashboard page, listed 3 customers through the Stripe
SDK on port 4011, and ran a Modal Function over gRPC on port 4032.

## Parity, measured (2026-12-22)

| Check | Result |
|---|---|
| GitHub responses against GitHub's published OpenAPI spec | 2,137 of 2,137 checks (100%) |
| GitHub against api.github.com (public data, no token) | 1,089 of 1,098 checks (99.2%) |
| Kalshi against Kalshi's public market data | 195 of 201 checks (97.0%) |

The first spec run found 66.2% (630 of 952): GitHub objects were missing most of their hypermedia
URL fields, `milestone`, `_links` and the public profile fields. The first live run found GitHub at
94.1% and Kalshi at 73.7% (newer market and event fields). Both were fixed from the reports. One
spec failure turned out to be a bug in the checker (it applied `allOf` before `nullable`), fixed
and covered by a test.

## Not verified

- `npm audit` reports a moderate advisory (GHSA-w5hq-g745-h8pq) in `uuid`, pulled in by `@okta/okta-sdk-nodejs` through `njwt` and `node-jose`. It is a dev dependency used only by the Okta tests, the affected call (passing a buffer to uuid v3/v5/v6) is not made here, and the only fix npm offers is downgrading the SDK to 7.x. `node-quickbooks` (the QuickBooks tests) adds moderate advisories in `fast-xml-parser` and `underscore`; it is also a dev dependency, and the simulator does not use it. Runtime dependencies audit clean (`npm audit --omit=dev`).

- Live comparison covers GitHub and Kalshi public endpoints only (`understudy parity --live`, results in `docs/parity-results.json`). The other vendors need accounts, so their fidelity rests on the official SDKs, their public references, and, for Jira, jira.js's response schemas.
- The dashboard on a real phone. It was checked at 390 px with Chrome DevTools viewport emulation:
  no tab (Calls, State, Faults with a rule added, Snapshots, Checks) scrolls the page sideways, and
  the fault table scrolls inside its own box.
