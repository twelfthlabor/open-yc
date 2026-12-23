# dramatis

Turn any book or story into an audiobook where every character has their own voice. Give it a link,
a file or pasted text. It separates narration from speech, works out who says each line, casts a
voice for each character, and starts performing within seconds while it makes the rest.

Free and open source (MIT). No account needed. It works with no API key: speech runs on your own
machine, or in your own browser on the hosted site.

**Not affiliated with Audora.** This is an independent rebuild of the same jobs, using none of its
code, name, art or copy. What Audora does, as I observed it, is in [docs/RESEARCH.md](docs/RESEARCH.md).

Picking this project up? Start with [docs/HANDOFF.md](docs/HANDOFF.md). The hosted copy is at [dramatis-one.vercel.app](https://dramatis-one.vercel.app).

## Run it

Needs Node 22.18 or later.

```bash
git clone https://github.com/twelfthlabor/open-yc
cd open-yc/dramatis
npm install
npm run start        # http://127.0.0.1:47400
```

The voice model downloads once (about 90 MB) on first use. Your library is one file,
`~/.dramatis/library.db`.

Optional settings:

| Setting | What it does |
|---|---|
| `ANTHROPIC_API_KEY` | Claude checks who speaks each line. Billed to your key. `DRAMATIS_MODEL` picks the model. Default: `claude-opus-5-5`. |
| `OLLAMA_MODEL`, `OLLAMA_HOST` | The same check with a local Ollama model. See the limits below. |
| `PUBLIC_URL` | This server's address, for sign-in links. Required if it is not on localhost. |
| `RESEND_API_KEY`, `MAIL_FROM` | Sends sign-in emails. Without it, links print in the terminal. |

## What it does

- **Add a book:** a link, an epub, pdf, docx or txt file up to 15 MB, or at least 200 characters of pasted text.
- **Finds the cast:** dialogue tags, action beats, pronouns, turn-taking and vocatives decide each line's speaker, and names like Tobias and Old Tobias merge into one character.
- **Casts voices:** by gender and voice quality, best voices to the biggest parts. A narrator's voice is never given to a character. In a huge cast, shared voices differ in speed.
- **Plays while generating:** audio starts from the first lines and is made ahead of where you are listening. Seek somewhere new and generation moves there.
- **The script:** each spoken line under its speaker, narration in italics, the current word marked. Tap any line to play from it.
- **The Score:** the seek bar is the chapter drawn with a lane per character, so you can see who speaks when.
- **Library:** continue listening, generated covers, filters, removing books.
- **Share by link:** a book's link is unguessable. Whoever opens it gets their own progress and sees it under Shared with you.
- **Accounts (server only):** email link sign-in. Books you made before signing in stay yours, as long as you open the link in the browser that asked for it.
- **Save a chapter as MP3.** Keyboard: space to play and pause, arrows to skip 10 seconds. Lock-screen controls work.

## Two ways it runs

| | Self-hosted server | Hosted site |
|---|---|---|
| Speech model runs on | Your server's CPU | The visitor's device (WebGPU, or slower WASM) |
| Library lives in | SQLite | That browser's IndexedDB |
| Share links and accounts | Yes | No: books stay in one browser |
| HLS playlist for other players | Yes | No |
| Cost to run | Your server | One small function, for link imports |

Both use the same pipeline in `src/core`.

## API (server)

Modeled on the requests I observed Audora making:

```
POST /api/books                              {text} or {url} or a multipart file
GET  /api/books, /api/books/:id
GET  /api/listen/:id/transcript.json?chapter=N    lines with speakers and word timing
GET  /api/listen/:id/chapter/N/playlist.m3u8      HLS, grows until the chapter is done
GET  /api/listen/:id/seg/:chapter/:seq.mp3        one MP3 per line
GET  /api/listen/:id/chapter/N/download.mp3
POST /api/playback/heartbeat                      saves your place, steers generation
POST /api/auth/email, GET /api/auth/verify, POST /api/auth/logout
```

## How well it works, measured

**Speaker detection with rules alone** is 69% correct across the 28 novels of the
[Project Dialogism Novel Corpus](https://github.com/Priya22/project-dialogism-novel-corpus)
(47,003 lines). I improved the rules by reading mistakes in 14 of the novels. The other 14 were kept for
checking, and show what to expect on a new book:

| In the 14 held-out novels | Correct |
|---|---|
| All lines | 68.7% |
| A tag names the speaker ("said Anna") | 87.7% |
| A pronoun or description ("he said", "the man said") | 58.4% |
| Nothing says who it is | 56.2% |

It ranges from 43% on the hardest book (*A Passage to India*) to 85% on *Anne of Green Gables*. These are
hard 19th and early 20th century novels, where a line can go many turns untagged. Expect noticeably better on modern, tag-heavy
fiction, but expect some wrong voices. On the test passage I ran through Audora, the rules match its
labels on all 28 lines. That is one passage, written to be tricky, not a general comparison.

Reproduce it: clone the corpus to `.corpus/pdnc` (see the top of `scripts/eval-attribution.ts`), then
`npm run eval:attribution`. The corpus has no license, so it is not in this repo.

**Speech speed:** from about real time to 1.7 times slower on a Ryzen 7 5800X CPU, depending on what else the
computer is doing. A long novel takes many hours in total. Playback starts at once, but can catch up with
the recording and wait.

## Known limits

- **Link import depends on each site allowing it.** See the table below. A refusal is reported, not worked around: no browser impersonation, no proxies. Pasting the text always works.
- **English only.** kokoro-js ships English voices. Audora has a Hindi sample; this cannot do that.
- **The LLM pass is only partly proven.** It is tested with a mock provider and against a real local Ollama server. On the one real run, `llama3.2:3b` answered with valid JSON but no line labels, so nothing changed. It has not been run against the real Claude API, because that costs money. Treat Claude mode as unmeasured.
- **Word timing is an estimate** fitted to the pauses in the audio, not forced alignment. It can drift within a long sentence.
- **Non-speech quality:** voices are Kokoro's. They have little emotional range compared with commercial voices.
- **Phones:** the hosted site's model download is large and speech is slow without WebGPU.

### What each link source did when tested

Tested on 2026-11-06 from one residential connection, with an honest user agent. Other networks may
differ, and the hosted function runs from a data center, where refusals are more likely.

| Source | Result | What to do when it refuses |
|---|---|---|
| Substack (`*.substack.com`) | Works on free posts: 2 of 2 real posts imported | Custom domains are not accepted, since only known hosts are fetched. Paste the text. |
| Wattpad | Works: all parts of a real 33-part story, through its public endpoints. Up to 100 parts per story. | Paste the text. |
| AO3 | Refused, status 418 | On the work's page, choose Download, then EPUB, and upload the file. |
| Reddit | Refused, status 403 | Paste the text. |
| Medium | Refused, status 403 | Paste the text. |

## Checks

```bash
npm test             # rules, chapters, files, links, voices, timing, library, API, auth, security
npm run typecheck
npm run build
npm run e2e          # a real browser with the real speech model, on an empty library
```

## Layout

```
src/core/       the pipeline: ingest, cast, timing, render, library, generator
src/server/     SQLite store, HTTP API, sign-in, the speech model in Node
web/            the app: landing, library, player, the browser backend
api/import.ts   the hosted site's link reader
scripts/        accuracy evaluation, sample rendering
```

The design draws on creative personal sites, using ideas rather than copying them: Lynn Fisher's
book-like contents with dotted leaders, Rauno Freiberg's precise ruler ticks (the Score), Bruno Simon's
idea that an interface is a place to play (tap a name on the playbill to hear them), and Josh Comeau's
small responses to what you do.

## License

MIT. Voices: [Kokoro-82M](https://huggingface.co/hexgrad/Kokoro-82M), Apache-2.0. Sample scenes are
public-domain texts from Project Gutenberg.
