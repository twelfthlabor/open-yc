# patchbay

Use a website once, and your agent can do it from then on. patchbay turns a recording of you doing a
task in the browser into a tool that programs and agents can call, over MCP or HTTP. It is for sites
with no API: supplier portals, booking systems, internal admin pages.

There is no model and no key. The recording is worked out by rules, on your computer, and the same
input sends the same requests every time.

![The page, showing which value goes into which request](docs/page.png)

An open-source rebuild of the product category that Pomerado (YC F26) works in. Not affiliated with it,
and it uses none of its code or copy. See [docs/RESEARCH.md](docs/RESEARCH.md) for what that product
does and [docs/PARITY.md](docs/PARITY.md) for what this one matches.

## Try it

The web page is live at [patchbay-ivory.vercel.app](https://patchbay-ivory.vercel.app). To run it yourself you need Node 22.18 or newer:

```
npm install
npm run dev                       # the web page, with a sample already open
```

Or from the command line, with the made-up supplier site that comes with it:

```
node examples/portal.ts           # leave running: http://127.0.0.1:47610, buyer / harbor-demo
```

1. Open the site signed out. In dev tools choose Network and tick "Preserve log".
2. Sign in, search the orders for `lamp`, and export the HAR file as `orders.har`.
3. Make the tool, saying what you typed:

```
node src/cli.ts build orders.har --name orders --input query=lamp --about "Search orders"
export PATCHBAY_ORDERS_USER=buyer PATCHBAY_ORDERS_PASSWORD=harbor-demo
node src/cli.ts run orders.tool.json query=rope
```

```json
{ "title": "Orders | Harbor Supply",
  "tables": [{ "name": "Orders", "rows": [{ "Order": "88145", "Customer": "Crane & Sons", "Item": "Rope cleat", "Total": "$270.00", "Status": "Open" }] }] }
```

(Shortened: the real answer has two rows.)

## Give it to an agent

```json
{ "mcpServers": { "patchbay": {
    "command": "node",
    "args": ["/path/to/patchbay/src/cli.ts", "mcp", "/path/to/tools"],
    "env": { "PATCHBAY_ORDERS_USER": "", "PATCHBAY_ORDERS_PASSWORD": "" } } } }
```

Every `.tool.json` file in the folder becomes a tool. Tools that change something on the site are marked
so, and agents that respect the mark ask you first. `node src/cli.ts serve <folder>` offers the same
tools over HTTP on this computer, described at `/openapi.json`.

## How it works

For the request that has the answer, patchbay looks at each value the browser sent:

| The value | What the tool does |
|---|---|
| You named it with `--input` | Asks for it each time |
| The site had just handed it out: a form token, an id, a token in a script | Fetches that page again and reads the new one |
| A password, user name, key or cookie | Reads it from an environment variable. It is never written to the file |
| Anything else | Sends it as recorded, and tells you if it looks like it may expire |

It keeps only the requests that are needed, signs in first if the recording shows how, and carries
cookies between steps. Pages come back as their tables (or their text, if they have none) and JSON
comes back as it is. A CSV file that you downloaded comes back as rows.

If the site asks for a six-digit code from an authenticator app, give the tool the setup key (the long
code beside the QR code) in `PATCHBAY_<TOOL>_TOTP`, and it makes a fresh code on each run. The key is as
sensitive as your password: together they are everything needed to sign in.

**When a site changes, you hear about it.** The tool file holds the outline of the answer: column names,
field names and types. If a run comes back different, it returns no data and says what moved, such as
`"Total" is missing from the table "Orders", which now has "Amount"`. `node src/cli.ts check <folder>`
runs every read-only tool with its example and exits 1 if any changed, so it can run on a schedule.

## Safety

- A HAR file can contain your password and cookies. Do not share or commit one. Tool files contain
  neither, and patchbay checks for them before it saves. Values you type outside a password field are kept
  as examples unless they look like a user name or key, so read the file before you share it.
- A tool can only talk to the site it was recorded on. Redirects to other sites, or from https to http,
  stop the run.
- A tool file decides where your secrets are sent. Read one before running it if someone else made it.
- Tools that change something need `--yes` on the command line.
- It says who it is (`patchbay/0.1`) and does not try to get past bot protection. Use it where you have an
  account and the site's terms allow automation.

## What it does not do

- Sites whose requests are signed or encrypted by scripts in the page, or that need a captcha.
- Codes sent by text message or email, passkeys, or a prompt on your phone. Use `--session cookie` with a
  cookie from your browser until it expires.
- Repair itself. When a site changes, record again.
- File uploads, or downloads other than CSV.
- Turn cards and lists into rows. Only real tables become rows; the rest comes back as text, and a change
  to a text page is not noticed.

## Checks

```
npm run typecheck
npm test            # 51 tests, against recordings made in real Chrome and a live local site
npm run build
npm run e2e         # drives the page in Chrome, downloads a tool and runs it
```

`node scripts/record-fixtures.mjs` makes the test recordings again. [docs/PARITY.md](docs/PARITY.md)
lists what was checked, including one run on a public practice site.

MIT licensed.
