# Parity with Pomerado

Capabilities are paraphrased from the sources in `RESEARCH.md`. "Verified" says how, on 2026-12-22, on
Windows with Node 24.

| # | Capability | Status | How it works here, and how it was verified |
|---|---|---|---|
| 1 | Make a tool for a site with no API | **done, from a recording** | `src/core/build.ts`. Five recordings made in real Chrome give working tools for a table search, a JSON search behind a one-time token, a form that writes, a CSV export, and a search behind a two-factor sign-in. |
| 2 | Make it from a prompt | **not done, by design** | That needs a model. You do the task once instead. |
| 3 | MCP server | **done** | `src/server/mcp.ts`, over standard input and output. Tested with the official SDK client: list, call, error, unknown tool. |
| 4 | REST with an OpenAPI 3.1 description | **done, local only** | `src/server/http.ts`. Tested for bad input, large bodies, web page origins and changed host names. The description passes a validator for the OpenAPI schema. |
| 5 | Read and write marks | **done** | Anything that posts is a write until you say otherwise. MCP hints carry it, and the command line needs `--yes`. There is no separate "ask" mark: the agent decides whether to ask. |
| 6 | Try a new tool with its example | **done** | `patchbay check`. |
| 7 | Sign-in | **done** | Replays the recorded sign-in with your own user name and password, or uses a cookie from your browser. Both tested on the live local site. |
| 8 | Two-factor codes | **done for authenticator apps** | `src/core/totp.ts` makes the code from your setup key. Checked against the values in RFC 6238, and by signing in to the local site. Six-digit, 30-second codes only. For codes by text message or email, use a cookie. |
| 9 | Notice when a site changes | **done for tables, CSV and JSON** | The answer is compared with the recorded outline. Tested against a redesigned copy of the site. Pages without tables are not compared, nor is a CSV file that the browser saved without recording it, which is what Chrome does. |
| 10 | Repair a tool automatically | **not done** | It says what changed. Record again. |
| 11 | Hosted service, schedules, logs | **not done** | It runs on your computer. The web page only makes tool files. |
| 12 | Refuse banks and government sites | **not done** | The README says to use it where automation is allowed. Nothing blocks a site. |

## A run on a site we did not make

`https://quotes.toscrape.com`, a public site made for practising this. The recording signs in and uses its
search form, which passes a long state value from page to page. The tool had five steps, read the state again
at each one, and returned the right quotes for two authors that were not in the recording. That run found
three faults, now fixed and tested: a sign-in with an empty password field was not recognised, so a value
typed there was saved in the tool file; text outside paragraphs and lists was dropped; and the tool did not
say that it cannot notice changes on a page without tables.

It has not been tried on other real sites, so expect some that do not work.
