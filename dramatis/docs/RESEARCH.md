# What Audora ships

Audora (YC F26, audora.art) turns a book or story into an audiobook where every character has their
own voice. This file records what I saw using the live app on 2026-11-06, without an account, plus
its public site and YC profile. dramatis uses none of Audora's code, name, art or copy.

Sources: <https://www.ycombinator.com/companies/audora>, <https://audora.art>, <https://app.audora.art>,
<https://app.audora.art/billing>.

## Observed flow

1. **Add a book.** One form: paste a link (Wattpad, AO3, Reddit, Medium, Substack), choose a file
   (epub, pdf, docx, txt, up to 15 MB), or paste text. The paste button stays disabled until the
   text has at least 200 characters.
2. **Player opens in seconds.** The URL becomes `/f/<32-char id>`, and audio autoplays about five
   seconds after submitting, while skeleton lines stand in for the page: "The written page will
   appear as the chapter becomes available".
3. **Text appears as a script.** Each spoken line has the speaker's name above it. Narration is
   italic. Quote marks are stripped. Dialogue tags are separate narrator lines, so
   `"The ferry stopped running at noon," he said. "I rowed across."` becomes three lines.
4. **The active word is highlighted** while it plays. Tapping any line seeks to it.
5. **Side panels.** Contents list, current speaker with initials avatar and time, and a generated
   fantasy route map that is a seek slider with chapter waypoints.
6. **Transport bar.** Play and pause, time, seek, a mark at the preview limit, and speed.
7. **Preview limit.** A soft dialog at 1:00, with the free preview continuing to the 2:00 mark. A
   second free book requires an email sign-in.
8. **Library.** Continue listening card (cover, chapter, time left, last voice, progress), filters
   All, Yours, Gifts, Previews, sort by recently played, and a generated cover per book.
9. **Accounts.** Email magic link, no password. Anonymous sessions hold a library first.
10. **Plans.** $5.99 a week for 3 books, $19.99 a month for 10, $209.99 a year. Books over 120,000
    words count as more than one.

## Observed backend behavior

From my own session's network requests:

| Request | Behavior |
|---|---|
| `GET /api/v2/listen/<id>/chapter/1/preview.m3u8` | HLS `EVENT` playlist polled every few seconds. It grows as lines finish, then gains `#EXT-X-ENDLIST`. |
| `GET /api/v2/listen/<id>/seg/0001/00002.mp3` | **One MP3 per line**, about 128 kbps. Segment duration equals line duration. |
| `GET /api/v2/listen/<id>/transcript.json` | Polled. Holds the lines below. Returned one transient 503. |
| `POST /api/v2/playback/heartbeat` | Every 10 to 20 seconds. Saves the listener's position. |

Each transcript line has: `seq, chapter, line, text, character, isSpoken, voiced, role, durationMs,
startMs, estimatedWords[{text, atMs}], words[{text, startMs, endMs}], timing{available, version}`.
`estimatedWords` exist at once. `words` arrive later from an alignment pass, relative to the line.

## Attribution on my test passage

I pasted an original 915-character story with deliberately awkward attribution. Audora got every
speaker right, including:

- A character first named two speeches later: "he said" resolved to Mr. Crane.
- A description resolved to a name: "the stranger replied" to Mr. Crane.
- Merged names: Old Tobias, Tobias; Mr. Crane, Crane.
- Untagged turns: "Somebody did." and "Get out of my house."
- Vocatives: "No, Marta. Not this time." is spoken to Marta, not by her.

The result is stored as `tests/fixtures/audora-observed.json` and used as a test target.

On the public Dracula sample, first-person narration is labeled Jonathan Harker, so a first-person
narrator gets that character's voice.

## What I could not observe

Sign-in blocked a second book, and I did not create an account or buy a plan, so these are unseen:
multi-chapter splitting on my own input, link import, file upload, the paid experience, and gifts.
Chapter behavior is inferred from the contents panel and chapter selector. Which models Audora uses
for attribution and speech is unknown. I read speed control from its label only: a scripted click
did not change the rate.

## Parity checklist

| Audora | dramatis | Status |
|---|---|---|
| Link import: Wattpad, AO3, Reddit, Medium, Substack | Same five hosts, allowlisted. Wattpad and Substack work; AO3, Reddit and Medium refused when tested, and I did not work around that | Partial, see README |
| Upload epub, pdf, docx, txt up to 15 MB | Same | Done |
| Paste text, minimum 200 characters | Same | Done |
| Finds speakers, separates narration and dialogue tags | Rule engine, optional LLM | Done |
| Distinct voice per character | Kokoro voices chosen by gender and quality | Done |
| Plays while still generating | Generates ahead of the playhead | Done |
| HLS playlist that grows, one MP3 per line | Same in server mode | Done |
| Polled transcript with estimated then aligned words | Same | Done |
| Word highlight, tap a line to seek, speed | Same | Done |
| Contents, current speaker, seekable visual | The score: a lane per character | Done, different design |
| Heartbeat and resume | Same | Done |
| Library, covers, continue listening, filters | Same; Gifts becomes Shared | Done |
| Magic-link accounts, anonymous first | Same in server mode | Done |
| Paid plans and preview limit | Left out on purpose: it is free and open source | Different |
| Non-English stories, such as Audora's Hindi sample | Not supported: kokoro-js ships English voices only | Gap |
