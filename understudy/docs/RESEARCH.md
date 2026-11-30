# Research: Rystic

Retrieved 2026-11-29. Quotes are short and attributed; everything else is paraphrased.

## Why this company

The open-yc README asks for a YC company whose core product can be rebuilt as software, without
regulated services or proprietary data. Of the Fall 2026 (F26) batch, Rystic fit best:

- Pure software. Its product is a set of local API simulators, a CLI, an MCP server and state UIs.
- Not already open source. Several F26 developer tools are (Caveman, Herdr, Agent Relay, Terse,
  Limnion, Phone Harness), so rebuilding them adds little.
- Every claim is checkable. A simulator either works with the vendor's own SDK or it doesn't.
- It fits the rest of open-yc, which is tooling for people building with AI agents.

Rejected: Databuddy (already open source), Pomerado (website-to-API scraping is brittle to
verify), Mirrors (overlaps backchannel), and every hardware, fintech, legal, health or
data-moat company in the batch.

## Sources

| Id | Source |
|---|---|
| S1 | https://www.ycombinator.com/companies/rystic (company page with the launch post text) |
| S2 | https://rystic.ai/ (homepage) |
| S3 | https://rystic.ai/pricing |
| S4 | https://rystic.ai/docs and https://rystic.ai/docs/installation |
| S5 | https://www.rystic.ai/docs/intercept.md |
| S6 | https://www.rystic.ai/docs/mcp-server.md |
| S7 | https://www.rystic.ai/docs/network-profiles.md |
| S8 | https://www.rystic.ai/docs/licensing.md |
| S9 | https://www.rystic.ai/docs/concepts/snapshots-and-test-cases.md |
| S10 | https://rystic.ai/simulators |

## What Rystic ships

- **Company.** YC F26, two founders, San Francisco. The launch post is titled "Test your AI agents
  with local copies of Slack, Stripe, and Google Drive" (S1).
- **Catalog.** 23 vendor simulators listed as available (Slack, GitHub, Stripe, Linear, Gmail,
  Notion, S3 and others) and 5 marked "soon" (S2). The launch post said 17 (S1).
- **Connection.** Swap the vendor's base URL for localhost, or use an interception proxy that sets
  `HTTPS_PROXY` and a CA bundle so unmodified code reaches the simulators (S4, S5).
- **State.** Simulators are stateful. Every boot and reset starts from the same state, with a
  pinned clock and a fixed RNG seed. Named scenarios are compiled in. Records can be seeded, and
  state can be snapshotted and restored (S4, S9).
- **Faults.** Per-endpoint network profiles add delay and jitter, refuse calls by rate or by call
  number with a chosen status, body and headers, and use a seeded stream so runs repeat (S7). Real
  rate limits are opt-in. Other faults revoke credentials, duplicate webhook deliveries and cap
  page sizes (S4).
- **Observation.** An egress log of what the service would have sent, call logs, state inspection
  and state diffs (S4, S6).
- **Test cases.** Save a run as a test case with a drafted eval, then re-grade later runs "with no
  model" (S9).
- **MCP.** A local stdio MCP server with tools such as start, seed, load scenario, inspect state,
  list calls, diff state, advance clock, and save and check test cases (S6).
- **UIs.** A per-simulator state UI on every plan. Vendor-look UIs ("verified UIs") are Pro only (S8, S2).
- **Fidelity.** Published parity percentages per simulator from running the same requests against
  the live API and the simulator, for example Slack at 95.0% of 884 checks (S2).
- **Pricing and running.** Free covers GitHub, Linear and Slack, one seat and 10 hours a month.
  Pro is $89.99 a seat a month. Free and Pro simulators check in with a lease server while they
  run, and fully offline use needs Enterprise (S3, S8). Install is Mac and Linux, with a Windows
  build on request (S4).

## What understudy does differently

- Free, MIT-licensed, no account, no lease server, nothing leaves the machine.
- Runs on Windows as well as macOS and Linux (plain Node, no native binaries).
- One dashboard across all simulators (calls, state, events, faults, clock, snapshots, checks),
  rather than one UI per simulator.
- Check files are plain, documented JSON. Rystic's grading file syntax isn't public.
- Signed webhook forwarding to your own URL (`--forward`) for the vendors that sign webhooks, with
  secrets the vendors' own verification code accepts.
- Live keys are refused by the Stripe simulator.
- Things Rystic's public docs don't mention: recording a run and replaying it with a diff of every
  response; running unmodified code through an interception proxy (`understudy exec`), which caught
  real requests leaking to vendor hosts during development; a parity tool anyone can run
  (`understudy parity`); Modal over real gRPC using the client's own message definitions; Kalshi
  order matching and settlement on the simulated clock; Lob mail tracking that advances with the
  clock; and Word documents whose paragraphs can be checked after an agent writes them.

It covers the same 23 vendors. Its parity numbers are measured against public endpoints and
GitHub's published spec rather than against every live API (see `PARITY.md`, row 18), and the
comparison here is with Rystic's public documentation, not with the product in use.
