# Parity with Rystic

Sources are in `RESEARCH.md`. Status: **done**, **partial**, **not done**, or **different**. "Tests"
means `npm test`, which drives each simulator only through that vendor's official client package
(23 of them, from `stripe` to `modal` and `@microsoft/microsoft-graph-client`). Other evidence is
in `VERIFICATION.md`.

| # | Rystic capability (paraphrased) | Source | Status | How it works here, and how it was verified |
|---|---|---|---|---|
| 1 | Local, stateful simulators of vendor APIs | S1, S2 | **done** | Stripe, Slack, GitHub, Gmail, Google Drive, Jira, Clerk, Dropbox, PayPal, Lob, Okta, Shopify, QuickBooks, Kalshi, Modal, Word (through Microsoft Graph), Resend, Notion, Airtable, Anthropic, Linear, PostHog and S3, in depth: all 23 of the vendors Rystic lists. Tests: 22 Stripe, 14 Slack, 23 GitHub, 9 Resend, 7 Notion, 7 Airtable, 6 Anthropic (including a scripted tool-use agent loop and streaming), 5 Linear, 5 PostHog, 6 S3, 5 Gmail, 5 Google Drive, 5 Jira, 5 Clerk, 3 Dropbox, 4 PayPal, 6 Lob, 4 Okta, 7 Shopify, 6 QuickBooks, 6 Kalshi, 8 Modal, 8 Word. |
| 2 | Connect by swapping the base URL; credentials in the vendor's shape | S4 | **done** | Each SDK takes a host or base URL. Tests construct the real clients that way. |
| 3 | Connect with no code change, through an interception proxy | S5 | **done** | `understudy exec [--check case.json] [--strict] -- <command>` starts the simulators and an HTTPS proxy with a local CA (`node-forge`), and runs the command with the proxy and CA set. A Node preload routes SDKs that bring their own https agent (Stripe's) through the proxy too. Tested: an unmodified script using the Stripe, Slack, Octokit and Anthropic SDKs plus plain `fetch` reaches only the simulators, and strict mode refuses other hosts. Covers Node; other languages aren't tested yet. |
| 4 | Deterministic resets: pinned clock, fixed seed | S4 | **done** | `Sim.reset` resets the clock to 2026-01-01, the id counters, the fault rules and the fault RNG. A test checks that ids repeat after a reset. |
| 5 | Named scenarios, seeding | S4 | **done** | One realistic scenario per vendor (23 in all, from `roastery` to `documents`) and an `empty` one. `POST /_understudy/seed`. Tests load scenarios and seed records. |
| 6 | Snapshots and restore | S9 | **done** | State, clock, counters and events. Tested through the hub API. |
| 7 | State diff | S6 | **done** | Created, changed and deleted ids per table. Tested. |
| 8 | Clock control, time-driven behavior | S6 | **done** | Stripe renewals, trial ends, `past_due` on a declined renewal, cancel at period end. Tested. |
| 9 | Network profiles: delay, jitter, refuse by rate or call number, seeded | S7 | **done** | Same model, keyed by `"METHOD /path-prefix"`. Tests check that the SDKs raise their own rate-limit errors and that Stripe's built-in retries recover from an injected 503. |
| 10 | Real rate limits, opt-in | S7 | **done** | `POST /_understudy/faults {"rate_limits": "real"}` uses each vendor's documented limit (Stripe test mode 25/s, Slack Tier 3 about 50/min, GitHub 5,000/h) and its own 429 or 403. Slack's per-method tiers are approximated by one limit. Tested: 30 parallel Stripe calls give exactly 5 `StripeRateLimitError`s. |
| 11 | Other faults: revoke credentials, duplicate webhooks, page caps | S4 | **done** | Same route, the `set_faults` MCP tool, and toggles in the dashboard. Each is tested through the SDKs: Stripe `api_key_expired`, Slack `token_revoked`, a duplicate delivery with the same event id, and a page cap that Stripe's auto-pagination still pages through. |
| 12 | Egress log of what the service would send | S4 | **done** | `GET /_understudy/events`, with each delivery's status. |
| 13 | Call logs | S6 | **done** | `GET /_understudy/calls`, with bodies, responses, timing and the fault that fired. |
| 14 | Save a run as a test case with a drafted eval; grade with no model | S9 | **done, different format** | `draft_checks` writes checks from a snapshot diff, and `understudy check` grades them (exit 1 on failure). The format is JSON documented in the README. Tested, including a case that passes after one run and fails after a duplicate run. |
| 15 | Local MCP server over stdio | S6 | **done** | 15 tools. Tested over stdio, and driven by a real Claude Code (Haiku) session (`VERIFICATION.md`). |
| 16 | Per-simulator state UI | S8 | **done, different** | One dashboard for all simulators, live over server-sent events. |
| 17 | Vendor-look UIs (Slack workspace, Stripe Dashboard) | S2, S4 | **done, plus GitHub** | The dashboard opens Slack on a Workspace tab (channels, DMs, history with mentions, threads in a side pane), Stripe on a Dashboard tab (test-mode bar, gross, refunds and net, payments with status pills, a payment drawer with a refund form, customers, subscriptions, invoices, Checkout sessions with a link to each payment page) and GitHub on a Repository tab (files by branch, issues and pull requests with label colors, conversation view, diffs). A person can act in them: post or reply as a member of the channel or direct message, refund a payment, pay at a checkout, comment as any user, merge a pull request. Actions go through `POST /act`, so they are ordinary API calls in the simulator: logged, faultable, and visible to the agent. Checked in Chrome at desktop width and at 390 px, where none of the views scrolls the page sideways. |
| 18 | Published parity against the live APIs | S2 | **done, measured differently** | `understudy parity` counts checks the way Rystic reports "95.0% of 884 checks" for Slack. Live (`--live`, no account needed): the same requests go to real public endpoints and each response is compared field by field. GitHub: 1,089 of 1,098 checks (99.2%); Kalshi: 195 of 201 (97.0%). Spec: GitHub simulator responses against GitHub's published OpenAPI description (`@octokit/openapi`): 2,137 of 2,137 (100%). The remaining live differences are listed in `docs/parity-results.json` (an authenticated-only field, an issue on one side that is a pull request on the other, GitHub's sub-issue, dependency and pinned-comment fields, and Kalshi fields that only some events have). Not compared live: vendors whose APIs need an account. Jira is checked against jira.js's response schemas in every test. |
| 19 | Webhooks | S4 | **done** | Stripe webhook endpoints and `--forward`, signed so `stripe.webhooks.constructEvent` passes. Slack Events API callbacks with `v0` signatures. GitHub repo hooks with `X-Hub-Signature-256`. All tested. |
| 20 | Compose and CI | S5 | **done** | `compose.yaml` and a `Dockerfile` run every simulator and the dashboard in one container with a health check; `scripts/compose-check.mjs` drives it from the host with the official SDKs. `understudy check` exits non-zero for CI, and the GitHub Actions matrix (Ubuntu, macOS, Windows; Node 22 and 24) passes. |
| 21 | Runs offline; Windows | S4, S8 | **better** | Always offline, no lease server, Windows supported. |
| 22 | Pricing | S3 | **different** | Free and MIT-licensed. |
| 23 | (not in Rystic's public docs) Record a run, replay it later and diff every response | | **extra** | `understudy record` / `understudy replay`, `POST /_understudy/replay` and the `replay` MCP tool. Tested: a recorded Stripe run (idempotency key, payment, refund, decline) replays 4 of 4 identical, and a tampered recording reports the one changed refund. |

## Known gaps worth doing next

- Live parity for the vendors that need an account (Stripe test mode, Slack, Notion and the rest):
  `understudy parity` runs public endpoints only, and nothing here holds anyone's keys.
- Slack file uploads and Socket Mode.
- Stripe Checkout in setup mode, discounts and embedded pages; Connect, disputes, and 3-D Secure (`requires_action`).
- GitHub check runs, forks, building commits from trees and blobs (`POST /git/commits`), and the GraphQL API.
- Modal client-streaming RPCs (stdin streaming) and Graph large-file upload sessions.
