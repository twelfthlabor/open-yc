# understudy

Local, stateful stand-ins for Stripe, Slack, GitHub, Gmail, Google Drive, Jira, Clerk, Dropbox, PayPal, Lob, Okta, Shopify, QuickBooks, Kalshi, Modal, Word, Resend, Notion, Airtable, Linear, PostHog, Amazon S3 and the Anthropic API, for testing AI agents and integrations
without touching the real services. Point the official SDKs at localhost and your code gets the
same object shapes, ids, errors, pagination and webhooks it would get from the vendor. Then
inspect what it did, break things on purpose, move time forward and grade the run.

Modeled on [Rystic](https://www.ycombinator.com/companies/rystic) (YC F26), which sells licenses
for the same idea. understudy is free, MIT-licensed, runs fully offline with no account or check-in
server, and works on Windows, macOS and Linux. See [docs/PARITY.md](docs/PARITY.md) for what
matches and what doesn't.

## Start

```sh
cd understudy
npm install
npm start            # builds the dashboard, then runs everything
```

```
understudy 0.1.0
  dashboard  http://127.0.0.1:4010

  Stripe  http://127.0.0.1:4011   scenario: roastery
          new Stripe("sk_test_understudy", { host: "127.0.0.1", port: 4011, protocol: "http" })
  Slack   http://127.0.0.1:4012   scenario: harbor
          new WebClient("xoxb-understudy", { slackApiUrl: "http://127.0.0.1:4012/api/" })
  GitHub  http://127.0.0.1:4013   scenario: widgets
          new Octokit({ auth: "ghp_understudy", baseUrl: "http://127.0.0.1:4013" })
```

Each simulator starts in a scenario with realistic data: a coffee subscription shop on Stripe, a
small team on Slack, a repo with issues and an open pull request on GitHub. Use `--empty` for
blank ones, or `--scenario stripe=empty`.

## The hosted copy

It's at [understudy-nine-silk.vercel.app](https://understudy-nine-silk.vercel.app). `npm run build:site` builds a landing page and this dashboard into `dist-site/`, with 20 of the 23
simulators running in the browser and no server. It's for looking around: your own code can't reach
a browser tab. Kalshi, Modal and Word need Node, so they only run locally.

## Run it in Docker

```
docker compose up -d --build     # dashboard on http://localhost:4010, simulators on 4011 to 4033
node scripts/compose-check.mjs   # smoke test from the host with the official SDKs
```

From another service in the same compose file, use `http://understudy:<port>`. The container
listens on all interfaces, which turns off the loopback Host check, so publish its ports only where
you would expose a test server.

## Point your code at it

Use the vendor's own SDK and change only the base URL:

```js
const stripe = new Stripe("sk_test_anything", { host: "127.0.0.1", port: 4011, protocol: "http" });
const slack = new WebClient("xoxb-anything", { slackApiUrl: "http://127.0.0.1:4012/api/" });
const github = new Octokit({ auth: "ghp_anything", baseUrl: "http://127.0.0.1:4013" });
const resend = new Resend("re_anything", { baseUrl: "http://127.0.0.1:4014" });
const notion = new Client({ auth: "ntn_anything", baseUrl: "http://127.0.0.1:4015" });
const airtable = new Airtable({ apiKey: "pat_anything", endpointUrl: "http://127.0.0.1:4016" });
const claude = new Anthropic({ apiKey: "sk-ant-anything", baseURL: "http://127.0.0.1:4017" });
const linear = new LinearClient({ apiKey: "lin_api_anything", apiUrl: "http://127.0.0.1:4018/graphql" });
const posthog = new PostHog("phc_understudyProjectToken0000000000000000", { host: "http://127.0.0.1:4019" });
const s3 = new S3Client({ endpoint: "http://127.0.0.1:4020", forcePathStyle: true, region: "us-east-1", credentials: { accessKeyId: "AKIAANYTHING", secretAccessKey: "x" } });
const mail = gmail({ version: "v1", auth: oauthClientWithAnyAccessToken, rootUrl: "http://127.0.0.1:4021/" });
const files = drive({ version: "v3", auth: oauthClientWithAnyAccessToken, rootUrl: "http://127.0.0.1:4022/" });
const jira = createCloudClient({ host: "http://127.0.0.1:4023", auth: { type: "basic", email: "agent@harbor.example", apiToken: "anything" } });
const clerk = createClerkClient({ secretKey: "sk_test_anything", apiUrl: "http://127.0.0.1:4024" });
const dbx = new Dropbox({ accessToken: "anything", fetch: (u, o) => fetch(u.replace(/^https://[^/]+/, "http://127.0.0.1:4025"), o) });
// PayPal's SDK has no base-URL option: run it under `understudy exec`, or pass an axios adapter (see tests/paypal.test.ts).
const postcards = new PostcardsApi(new Configuration({ username: "test_anything", basePath: "http://127.0.0.1:4027/v1" }));
const okta = new Client({ orgUrl: "http://127.0.0.1:4028", token: "anything" });
const shop = createAdminApiClient({ storeDomain: "harbor-coffee.myshopify.com", apiVersion: "2026-10", accessToken: "shpat_anything", customFetchApi: (u, init) => fetch(u.replace("https://harbor-coffee.myshopify.com", "http://127.0.0.1:4029"), init) });
QuickBooks.V3_ENDPOINT_BASE_URL = "http://127.0.0.1:4030/v3/company/"; // then new QuickBooks(id, secret, token, false, "9341453050298546", true, false, 75, "2.0")
const kalshiMarkets = new MarketApi(new Configuration({ apiKey: KALSHI_DEMO_KEY_ID, privateKeyPem: KALSHI_DEMO_PRIVATE_KEY_PEM, basePath: "http://127.0.0.1:4031/trade-api/v2" })); // the demo key is exported from understudy/src/sims/kalshi.ts
// Modal: set MODAL_SERVER_URL=http://127.0.0.1:4032 (understudy exec does it for you), then new ModalClient()
// Word: Client.initWithMiddleware({ baseUrl: "http://127.0.0.1:4033", middleware }) with a middleware that sets Authorization; the Graph SDK sends tokens only to https Graph hosts, so under understudy exec plain Client.init works
```

- **Stripe**: any `sk_test_` or `rk_test_` key works. Live keys are refused. Use Stripe's test
  payment methods (`pm_card_visa`, `pm_card_chargeDeclinedInsufficientFunds`, ...) to get approvals
  and declines.
- **Slack**: any `xoxb-` token acts as the workspace bot. `xoxp-<user id>` acts as that person, so a
  test can play the humans who talk to your bot.
- **Google Drive**: the Google client applies a client-wide `rootUrl` to normal calls but not to
  media uploads, so with only a base-URL swap an upload goes to the real www.googleapis.com. Pass
  `{ rootUrl }` as the second argument of each upload call, or use `understudy exec`, which routes
  every googleapis.com host to the simulators.
- **GitHub**: any token acts as the agent account. A token ending in `_as_<login>` (for example
  `ghp_x_as_mona`) acts as that user, so a test can play the maintainer.

## What each simulator covers

| Simulator | Coverage |
|---|---|
| Stripe | Customers (search included), payment methods and test cards, PaymentIntents (confirm, declines, manual capture, cancel), charges, refunds (partial and full), products, prices, subscriptions with trials, renewals and cancel at period end, invoices and paying them, events, webhook endpoints with signed deliveries, balance. Checkout Sessions in payment and subscription mode: `url` opens a payment page served by the simulator, where a person, a browser agent or a form POST picks a test card, sees a decline or pays and returns to `success_url`; unpaid sessions expire on the simulated clock. Setup mode, discounts, embedded pages and one-time prices in a subscription checkout get an error that says so. Form-encoded bodies, `expand[]`, cursor pagination, idempotency keys, and Stripe's error shapes, including `Received unknown parameter` when code invents a field. |
| Slack | `auth.test`, users (list, info, lookup by email), conversations (list, info, create, join, leave, invite, kick, archive, topic, members, history, replies), direct and group messages (`conversations.open`, posting to a user id, `im` and `mpim` lists and events), chat (post, threads, update, delete, permalinks, Block Kit), reactions, and `search.messages` (user tokens only, as in Slack). Private channels stay hidden from non-members. Cursor pagination and Slack's `ok: false` error strings. |
| Resend | Emails (send, batch all-or-nothing, get, list, schedule, reschedule, cancel; scheduled sends go out on the simulated clock), Resend's test inboxes (`delivered@`, `bounced@`, `complained@resend.dev`), domains with verification (sending from an unverified domain fails as it does on Resend), contacts by id or email, idempotency keys, and webhooks signed the way `resend.webhooks.verify` expects. Nothing is ever emailed. |
| Notion | API version 2025-09-03: users, search, databases and their data sources, data source queries (property and timestamp filters with `and`/`or`, multi-key sorts, cursor pagination), pages checked against the data source schema (`X is not a property that exists`), child pages, trash, blocks (append with `after`, update, delete, the 100-block and 2,000-character limits), comments and discussions, dashed or undashed ids, and webhooks with `X-Notion-Signature`. |
| Airtable | Records (list, get, create, update, replace, delete, batches of up to 10, all or nothing), `filterByFormula` with a real formula parser (field refs, comparisons, `&`, arithmetic, `AND`/`OR`/`NOT`/`IF`, `FIND`/`SEARCH`/`LOWER`/`LEN`, `TODAY()` on the simulated clock, `IS_BEFORE`/`IS_AFTER`, `DATETIME_DIFF`), sorts, `fields`, `maxRecords`, offset pagination, field validation and `typecast`, empty fields left out of responses as Airtable does, the meta API, and change notifications with `X-Airtable-Content-MAC`. |
| Anthropic | The Messages API with no model behind it: replies come from scripts you seed (`{match, reply, error, repeat}`), so an agent's tool-use loop runs the same way every time and costs nothing. Streaming that the SDK reassembles, `max_tokens` cut-offs, `count_tokens`, models, and the API's request checks (alternating roles, every `tool_result` paired with a `tool_use`, tool name rules, unknown models). Inject `529 overloaded_error` to test retries. |
| Linear | The GraphQL API, parsed with the reference `graphql` parser so the official SDK's own documents (fragments, aliases, variables) run unchanged: viewer, organization, teams and workflow states, users, issues by id or identifier (`ENG-1`), issue filters with nested comparators and `and`/`or`, cursor pagination, search, labels, comments, projects, sub-issues, and mutations to create, update, label, archive and delete issues and add comments. Typed errors (`invalid input`, `authentication error`, `ratelimited`) and webhooks signed with `Linear-Signature`. |
| PostHog | Event capture (the SDK's gzip-, deflate- or zstd-compressed capture V1 batches, and the older `/batch/` and `/i/v0/e/`), person properties from `$set`, `$set_once`, `$identify` and aliases, and feature flags evaluated with PostHog's own SHA-1 rollout hashing, so a user lands in the same bucket as on PostHog: rollouts, multivariate variants, payloads and person-property targeting. The private API to list events and people and to create and toggle flags. |
| Amazon S3 | Path-style REST and XML: buckets (create with name rules, head, delete only when empty, location), objects (put, get, head, copy, delete) with binary bodies, `x-amz-meta-*` metadata, ETags, `Content-MD5` checks, byte ranges, `If-None-Match`, streamed `aws-chunked` uploads, `ListObjectsV2` and `ListObjects` with prefixes, delimiters and continuation tokens, batch `DeleteObjects`, S3's XML errors (`NoSuchKey`, `NoSuchBucket`, `BucketNotEmpty`, `SlowDown`), and object-created and object-removed events. |
| Gmail | Mail that is never delivered: profile, messages (send with RFC 822 parsing and threading by `In-Reply-To`, insert to play incoming mail, get as full, metadata, minimal or raw, modify, batch modify, trash, untrash, delete), Gmail's search syntax (`from:`, `to:`, `subject:`, `label:`, `in:`, `is:`, `after:`, `newer_than:`, negation, free text, with spam and trash left out), threads, labels and drafts. Sent mail is logged as an outbound event. |
| Google Drive | Files and folders with a parser for Drive's `q` language (`name contains`, `'id' in parents`, `'email' in readers`, `trashed`, `starred`, `fullText contains`, `modifiedTime >`, `and`/`or`/`not`, parentheses), `fields` masks, paging, multipart and media uploads, downloads with `alt=media`, updates that move files between folders, copies, trash, recursive folder deletes, and permissions. Trashed files stay out of results unless the query asks about trash. |
| Jira | Cloud REST v3 with a JQL parser for `/search/jql` (`=`, `!=`, `~`, `IN`, `NOT IN`, `IS EMPTY`, date and priority comparisons, relative dates like `-7d`, `currentUser()`, `AND`/`OR`/`NOT`, parentheses, `ORDER BY`), ids-only results unless `fields` are asked for, token paging, projects, users, issues with Atlassian Document Format bodies (v3 rejects plain strings; v2 accepts them, as `jira.js` uses), edits with label and comment operations, transitions with resolution, assignment, comments, and sub-tasks. The tests run `jira.js` with schema checking set to throw, so every response shape is checked. |
| Clerk | Backend API v1: users (list with email, id and text filters, `order_by`, counts, create with duplicate, format and password-length errors, update, top-level metadata merge where `null` removes a key, ban, delete), organizations (creator becomes admin, slugs, membership caps, the last admin can't be demoted), memberships and invitations (duplicates refused, revoke). Errors use Clerk's `errors[].code` shape, so `@clerk/backend` raises `ClerkAPIResponseError` with the real codes. Only password hashes are stored. |
| Dropbox | API v2 RPC and content endpoints: list_folder (recursive, cursors), get_metadata, create_folder_v2, upload (add, overwrite and update modes, conflicts, autorename to `name (1).ext`, identical re-uploads as no-ops), download (bytes in the body, metadata in `Dropbox-API-Result`), delete_v2, move_v2 and copy_v2 of whole folders, search_v2, shared links, and the current account. Paths are case-insensitive, ids and revs resolve, files carry Dropbox's real block-wise `content_hash`, and errors use the 409 `error_summary` shape the SDK reports. |
| PayPal | OAuth client-credentials tokens, Orders v2 (create with amount, breakdown and item-total validation, `PayPal-Request-Id` idempotency, JSON Patch, capture, authorize, intent mismatch and double-capture errors) and Payments v2 (captures with PayPal's 3.49% + $0.49 fee breakdown, partial and full refunds, over-refund errors). The buyer step is simulated: opening the order's `approve` link approves it, and a `return_url` gets the usual `token`/`PayerID` redirect. Errors use PayPal's `name`/`details[].issue` shape, which the SDK raises as `ApiError`. |
| Lob | Print & Mail v1: addresses (validation, metadata filters), postcards and letters (inline or saved addresses, sizes, color, certified mail with tracking numbers, `use_type`, `Idempotency-Key`, the 5-minute cancellation window), and US address verification (normalization, ZIP+4, deliverability, and Lob's test keywords such as `deliverable_missing_unit`). Unlike Lob's own test mode, mail moves through USPS tracking as the simulated clock advances (Mailed to Delivered), with a webhook event per milestone. Ids and asset URLs match the patterns the SDK checks. |
| Okta | Management API v1: users with Okta's lifecycle (STAGED, PROVISIONED, ACTIVE, SUSPENDED, DEPROVISIONED; delete twice to remove), SCIM-style `search` and `filter` (`eq`, `ne`, `sw`, `co`, `gt`/`ge`/`lt`/`le`, `pr`, `and`/`or`/`not`, parentheses), `q` prefix search, the default password policy, login uniqueness, partial and full updates, groups and memberships, and the System Log with `filter` and `since`. Paging uses `after` cursors and `Link` headers, which the SDK follows. Errors use Okta's `errorCode` (E0000001, E0000007, E0000016...) and become `OktaApiError`. |
| Shopify | GraphQL Admin API, executed against a real schema (a subset of Shopify's types), so a misspelled field fails validation as it does on Shopify. Products, variants, customers and orders with Relay connections (first/last required, at most 250, cursors), Shopify search syntax (`status:active tag:coffee sku:HB-340 -tag:sale created_at:>2026-01-01`), sort keys, `node(id:)` lookups by `gid://` ids, and mutations with `userErrors`: productCreate (unique handles, a default variant), productUpdate, productDelete, productVariantsBulkUpdate, tagsAdd/tagsRemove, orderCancel (refund, restock). Every response reports Shopify's calculated query cost and leaky-bucket throttle status; queries over 1000 points fail with MAX_COST_EXCEEDED and an empty bucket returns THROTTLED. Webhooks are signed with `X-Shopify-Hmac-Sha256`. |
| QuickBooks Online | Accounting API v3: customers, items (service and tracked inventory), accounts, invoices and payments. The QBO query language: `SELECT * | COUNT(*) FROM`, `WHERE` with `=`, `<`, `>`, `LIKE`, `IN` joined by AND (OR is refused, as in QBO), `ORDERBY`, `STARTPOSITION`, `MAXRESULTS`, dotted fields such as `MetaData.CreateTime`, and inactive names hidden unless the query mentions `Active`. SyncToken optimistic locking (stale writes fail with 5010), sparse and full updates, duplicate-name and duplicate-DocNumber errors, Net 30 due dates, line math checked against `UnitPrice * Qty`, payments drawing down invoice balances (overpaying refused), void and delete rules, and customer balances. Webhooks are signed with `intuit-signature`. |
| Kalshi | Trade API v2 against a local exchange, with no real market or money involved: markets, events and order books (YES and NO bids), and orders through `POST /portfolio/events/orders` with price-time matching that fills at the resting price, Kalshi's YES/NO netting, its taker fee (0.07 x C x P x (1-P), rounded up to the cent), collateral checks, fill-or-kill, immediate-or-cancel, good-till-canceled, post-only, reduce-only, self-trade prevention, `client_order_id` uniqueness, cancel and decrease. Balance, positions with realized P&L, fills and settlements. Markets close (canceling resting orders) and settle on the simulated clock, paying $1 per winning contract. Requests are signed as on Kalshi (timestamp + method + path) and checked against registered Ed25519 or RSA keys; a demo key is built in and `POST /api_keys` registers more. |
| Modal | Modal's control plane over real gRPC on the simulator's port (HTTP/2 shares it with the control routes). Modal's gRPC API is private, so the simulator reads the message definitions from the installed `modal` package instead of copying them, and every call still goes through the normal pipeline: logged, faultable, replayable. Deployed Functions with CBOR arguments and results (`remote`, `spawn`, the SDK's retry of an internal failure, remote errors with tracebacks, timeouts, calls that finish only when the simulated clock passes their duration), Queues (blocking `get` in wall time, partitions, a 5,000-item partition limit), Secrets with required keys, apps, images, and Sandboxes with `exec` through the task command router, stdout and stderr, exit codes, terminate (137) and clock-driven timeouts (124). Sandbox commands never run on your machine: built-ins (`echo`, `cat`, `ls`, `pwd`, `env`, `true`, `false`, `exit`, `>`, `>>`, `&&`) and scripted responses answer them. |
| Word (Microsoft Graph) | Word documents as agents reach them, through Graph v1.0 drive items: folders and files by id or by path (`root:/Reports/Plan.docx:`), uploads with `@microsoft.graph.conflictBehavior` (fail, rename to `Plan 1.docx`, replace) and `If-Match` (412 on a stale eTag), downloads through 302 redirects to pre-authenticated URLs, `?format=pdf` conversion (406 for types Graph won't convert), search over names and document text, versions and restore, copy with a 202 and a monitor URL, sharing links, move and rename with conflict and cycle checks, and `@odata.nextLink` paging. Uploaded .docx files are unzipped and their paragraphs and heading styles kept in state, so a check can assert what an agent wrote; the tests build those files with the independent `docx` package. |
| GitHub | Repos, files and folders (read, create, update, delete, raw and object media types), commits, compare, trees and blobs with the ids git gives them, branches and refs (create, move, delete), labels, issues (filters, comments, labels, assignees, close reasons), pull requests with their commits, files and diffs (create, validation, reviews, closing linked issues) and merges by merge commit, squash or rebase that change the files and are refused on a conflict, issue search, repo webhooks signed with `X-Hub-Signature-256`. `Link` header pagination that `octokit.paginate` follows, the 422 validation shape, and rate-limit headers. |

## Control it

Every simulator has a control API under `/_understudy`. The dashboard and the MCP server use the
same routes.

| Route | What it does |
|---|---|
| `POST /_understudy/reset` `{"scenario"?}` | Back to a scenario, faults off. The same calls after a reset produce the same ids. |
| `POST /_understudy/seed` `{"customers": [...]}` | Insert records directly |
| `GET /_understudy/state?table=` | Read state |
| `GET /_understudy/calls` | Every request your code made, with bodies, responses and faults |
| `GET /_understudy/events` | Every webhook or event the vendor would have sent, and each delivery's result |
| `POST /_understudy/snapshot`, `POST /_understudy/restore`, `GET /_understudy/diff?since=` | Save, roll back, and see what changed |
| `GET /_understudy/draft?since=` | Draft checks from what changed since a snapshot |
| `POST /_understudy/clock` `{"advance": "31d"}` | Move simulated time. Subscriptions renew, trials end, cards decline. |
| `POST /_understudy/network` `{"profile": {...}}` | Faults: delay, jitter, refuse calls by number or by rate, with the vendor's own error and Retry-After |
| `POST /_understudy/faults` | Whole-service faults: `revoke_credentials`, `duplicate_webhooks` (a share from 0 to 1), `page_cap`, and `rate_limits: "real"` (the vendor's documented limit) |
| `POST /_understudy/check` `{"checks": [...]}` | Grade a run |

A network profile maps `"METHOD /path-prefix"` to a rule. Random draws come from a seeded RNG, so a
profile fails the same calls on every run:

```json
{ "profile": { "POST /v1/refunds": { "reject": { "on_calls": [1], "status": 429, "retry_after": 2 } },
               "* /api/chat.postMessage": { "delay_ms": 1500, "jitter_ms": 300 } } }
```

## Grade a run

A check counts records, calls or outbound events, narrows them with `where` (dotted paths), and
compares the count with `count`, `min` or `max`. Calls match by `method`, `path` (a prefix),
`path_regex` and `status`. No model grades checks, so the same run always gets the same result.

```sh
understudy check examples/refund-case.json     # exits 1 if any check fails
```

```json
{ "checks": [
  { "id": "one_new_refund", "sim": "stripe", "calls": { "method": "POST", "path": "/v1/refunds", "status": 200 }, "count": 1 },
  { "id": "nothing_deleted", "sim": "stripe", "calls": { "method": "DELETE" }, "count": 0 },
  { "id": "team_told", "sim": "slack", "events": "message", "where": { "event.channel_name": "deploys" }, "min": 1 }
] }
```

You don't have to write them from scratch. Take a snapshot, let the agent run, then press **Draft
checks** in the dashboard (or call `draft_checks`) and edit what it proposes.

## See it the way the vendor shows it

In the dashboard, Slack opens on a **Workspace** tab, Stripe on a **Dashboard** tab and GitHub on a
**Repository** tab, laid out like the products themselves. You can take part in a run from there:
post or reply in Slack as a member of the channel, refund a payment or pay at a checkout in Stripe,
read a pull request's diff and merge it, or comment on an issue as any user. Each simulator and tab
has its own address (`#github/view`, `#slack/calls`), so a link opens the same place. Those actions go through `POST /api/sims/<sim>/act` and reach the simulator as ordinary API
calls, so they show up in the call log and the agent sees them.

## Check parity with the real APIs

```
node src/cli.ts parity          # GitHub responses against GitHub's published OpenAPI spec
node src/cli.ts parity --live   # also compare with the real public GitHub and Kalshi APIs
```

Each type, required field and enum is one check, and so is each field of a live response. The
last run: GitHub 2,137 of 2,137 spec checks, GitHub 1,089 of 1,098 live checks (99.2%), Kalshi 195
of 201 (97.0%). `--live` reads only public data and sends no credentials.

## Run unchanged code

```sh
understudy exec --check examples/refund-case.json -- node agent.js
```

Starts the simulators and an HTTPS proxy, then runs your command so its calls to api.stripe.com,
slack.com, api.github.com, api.resend.com, api.notion.com, api.airtable.com, api.anthropic.com,
api.linear.app, us.i.posthog.com, s3.amazonaws.com (path style), gmail.googleapis.com,
www.googleapis.com and any *.atlassian.net site, api.clerk.com, api.dropboxapi.com, content.dropboxapi.com, api-m.paypal.com, api-m.sandbox.paypal.com, api.lob.com and any *.okta.com org, any *.myshopify.com store, quickbooks.api.intuit.com, sandbox-quickbooks.api.intuit.com, external-api.kalshi.com, api.elections.kalshi.com, demo-api.kalshi.co, graph.microsoft.com land on the simulators, with no base URL to change. A local certificate authority (in
`~/.understudy/ca`, trusted only by the child process) signs certificates for those hosts alone.
Other hosts pass through, or are refused with `--strict`. With `--check`, the run is graded
afterwards and the exit code says whether it passed. Tested with Node; other runtimes need their
own proxy and CA settings.

## Record and replay a run

```sh
understudy record stripe > run.json   # after your agent has run once
understudy replay run.json            # later: fresh reset, same calls, exit 1 on any difference
```

Resets are deterministic, so replaying a run against an unchanged simulator matches byte for
byte, ids included. That makes a recording a regression test for the integration without
running the agent (or paying for its tokens) again. Calls the network profile refused are
skipped.

## Receive webhooks

```sh
understudy run --forward stripe=http://localhost:3000/stripe/webhook --forward slack=http://localhost:3000/slack/events
```

Every outbound event is POSTed to those URLs, signed the way the vendor signs. The run output prints
the signing secret, so `stripe.webhooks.constructEvent` and Slack's request verification pass
unchanged. Stripe webhook endpoints created through the API get their own secret, as in Stripe.

## Use it from an agent (MCP)

```sh
claude mcp add understudy -- node /path/to/understudy/src/cli.ts mcp
```

`understudy mcp` starts the simulators in-process and serves MCP on stdio. If another understudy
already holds the default ports, it picks free ones. The tools are `list_sims`, `reset`, `seed`,
`inspect_state`, `list_calls`, `list_events`, `snapshot`, `restore`, `diff_state`, `draft_checks`,
`set_network`, `set_faults`, `replay`, `advance_clock` and `check`.

## Security

Everything listens on 127.0.0.1 and refuses requests whose Host header isn't loopback, so a web
page can't reach the control API by DNS rebinding. Dashboard writes need a JSON content type, which
a cross-site form can't send. `--host 0.0.0.0` (for containers) turns the Host check off. The Stripe
simulator rejects `sk_live_` keys and says so, in case a real key ends up in a test.

## Develop

```sh
npm test            # tests that drive the official stripe, @slack/web-api and @octokit/rest SDKs
npm run typecheck
npm run dev         # dashboard with hot reload, proxied to a running `understudy run`
```

Layout: `src/core/sim.ts` is the engine (clock, ids, snapshots, faults, webhook delivery),
`src/sims/*.ts` are the vendors, `src/server.ts` is HTTP and the control plane, `src/mcp.ts` is MCP,
and `web/` is the dashboard. Research and status are in `docs/`.
