# dramatis: where this stands

Written 2026-11-07. Read this first if you are picking the project up.

## The goal

The owner asked to use the Audora app for real, learn exactly what it does, and build a fully usable
version for the open-yc repo. The frontend may differ and should draw on creative personal portfolios.
The backend and behavior should match Audora.

## State of the work

**Nothing is committed or deployed.** All of it sits uncommitted on the local branch `dramatis`:
the `dramatis/` folder and `.github/workflows/dramatis.yml`, plus a row and layout line in the root
`README.md`. Commit and push only when the owner asks. Follow `~/.claude/CLAUDE.md`: no AI attribution
in commits or PRs, because a co-author trailer has blocked a PR before.

## Last verified results (2026-11-07, Windows, Node 24)

| Check | Result |
|---|---|
| `npm run typecheck` | Passes |
| `npm test` | 131 of 131 pass |
| `npm run build`, `npm run build:hosted` | Both build |
| `npm run e2e` (server mode, real browser, real speech model) | All pass |
| `node e2e/drive.mjs --url <vite preview> --hosted` (speech in the browser) | All pass |
| `npm run eval:attribution` | 59.9% overall, 71.8% on tagged or beat lines, across 28 novels |

To rerun the hosted test: `npx vite build --mode hosted`, then
`npx vite preview --host 127.0.0.1 --port 47421 --strictPort`, then run the e2e command above in another shell.
The accuracy evaluation needs the corpus in `.corpus/pdnc`, as the top of `scripts/eval-attribution.ts` explains.

The e2e covers paste and file upload (epub, docx, pdf, txt), playback, the word highlight, tapping a
line, the Score, speed, pause, resume, ready-made scenes and phone layout. In server mode it also covers
the HLS playlist, share links and email sign-in.

## What to do next, in order

1. **Get the code review done.** An independent review was started and died on a session limit, so **no
   second reviewer has read this code**. Ask for these areas:
   - SSRF in `src/core/ingest/link.ts` and `api/import.ts`.
   - Sessions and login tokens in `src/server/app.ts`.
   - Races in `src/core/generator.ts` and `Library.refine` in `src/core/library.ts`. For example, a line
     that started rendering in its old voice may be saved after being reassigned, and `saveBook` may
     overwrite a concurrent `readyLines` update. I suspect these but have not checked them.
   - Playback edge cases in `web/src/engine.ts`, such as revoking a blob URL still in use.
   - Differences between the three stores: `MemoryStore`, `SqliteStore` and `IdbStore`.
2. **Commit, with the owner's go-ahead,** then open a PR, as earlier projects in this repo did.
3. **Deploy the hosted build to Vercel.** `vercel.json` is written but has **never been deployed**.
   Check these on the real URL:
   - The `api/import.ts` function builds. It imports `.ts` paths, so it may need bundling.
   - The Content-Security-Policy allows the voice model download, including Hugging Face's redirect hosts,
     and the WASM runtime. The local preview does not send these headers, so they are untested.
   - A link import works from a data center. Sites may refuse more often there.
4. **Update the root `README.md` row** with the deployed link. Its Live app column says not deployed yet.
5. **Measure the Claude pass** if the owner approves the spend. It has never run against the real API.

## Decisions already made

- **Name:** `dramatis`, from *dramatis personae*.
- **Two deployments, one pipeline.** Only Vercel is available here, and it cannot run speech generation
  cheaply, so the hosted site runs the voice model in the visitor's browser. The self-hosted server has
  the fuller Audora-style backend: accounts, share links and HLS.
- **Voice model:** Kokoro through `kokoro-js`, Apache-2.0, no key or GPU needed. The owner listened to the
  clips and said they sound good. Candidates to try later: Chatterbox (MIT), VoxCPM2 (Apache-2.0).
- **No paywall.** Audora's plans and preview limit are left out on purpose.
- **Site refusals are not worked around.** AO3, Reddit and Medium refused plain requests. There is no
  browser impersonation or proxying, and AO3's adult-content confirmation is not clicked through. Errors
  tell people what to do instead.
- **Sample scenes** (`web/public/samples`, about 3.4 MB, meant to be committed) use passages where the rules
  do well. That flatters accuracy, so `README.md` states the real numbers. Regenerate with `npm run render:samples`.

## Known gaps

The full list is under Known limits in `README.md`. The biggest:

- Rules alone often pick the wrong speaker on hard older novels: about 60% correct overall.
- Link import works for Wattpad and Substack only. Medium and Reddit need pasted text, and AO3 needs its EPUB download.
- English only.
- The LLM pass has not been shown to improve anything. Claude has never been run for real, and `llama3.2:3b`
  returned no labels on its one real run.
- I could only observe Audora as an anonymous user. `docs/RESEARCH.md` lists what I could not see.

## Traps I hit

- `@hono/node-server` replaces the global `Response`, which breaks the voice model's first download.
  `src/cli.ts` passes `overrideGlobalObjects: false`. Do not remove it. Only a fresh data folder shows this
  bug, because a cached model hides it.
- Keep `@huggingface/transformers` pinned to the version `kokoro-js` uses (3.8.1). A second copy makes
  `env` settings apply to the wrong one.
- `dist/` holds whichever build ran last. Run `npm run build` before serving, not `build:hosted`.
- On Windows, `vite preview` needs `--host 127.0.0.1`, or the test cannot connect to it.
- `.data/` (scratch runs, model cache) and `.corpus/` are gitignored, and safe to delete.

## Other open-yc items, from the same session

These are unrelated to dramatis, and the owner has not decided on them:

- The live `visa-ai-application.vercel.app` appears to deploy from the private repo
  `twelfthlabor/visa-ai-application`, not open-yc. Its last push was Oct 15, so open-yc's Oct 28 country
  search change is probably not live. I could not confirm this in Vercel (access denied).
- `D:\Github Projects\visa-navigator` is an old clone with 22 uncommitted changes. Check it before deleting.
- `aiwarden` is not on PyPI and `backchannel-agents` is not on npm. Their READMEs already say how to install without that.
