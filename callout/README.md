# callout

Dispatch for plumbing, heating and electrical shops. callout decides which technician goes to which
job, says why, and works out what to change when someone goes home sick, a job runs over or a new
call comes in. A dispatcher takes each suggestion or leaves it.

There is no model and no key. It runs in the browser, and the shop's customers and sales never leave it.

![The front page: a road map with the vans on it and a button to send Carla home sick](docs/front.png)

![The board after a technician is taken off for the day, with the suggested changes beside it](docs/page.png)

An open-source rebuild of the product category that Fleety (YC F26) works in. Not affiliated with it,
and it uses none of its code or copy. See [docs/RESEARCH.md](docs/RESEARCH.md) for what that product
does and [docs/PARITY.md](docs/PARITY.md) for what this one matches.

## Try it

It's live at [callout-tan-nine.vercel.app](https://callout-tan-nine.vercel.app). To run it yourself you need Node 22.18 or newer:

```
npm install
npm run dev
```

The front page plays a made-up shop's day on a road map: send anyone home and the vans get new routes.
**Open the board** goes to the dispatcher's own page, `/board`.

It opens with a made-up shop in Sacramento: 8 technicians and 24 jobs. Press **Use this plan**, then
take someone off for the day, or paste a phone call under **Calls**.

For your own shop, go to **Shop** and load three CSV files. Each has an example to download.

| File | Needs | Can also have |
|---|---|---|
| Technicians | name, skills, home ZIP code | start and end of shift |
| Jobs | customer, ZIP code, job type | arrival window, skill, minutes, priority, equipment age, notes, phone, technician the customer knows |
| Finished jobs | technician, job type | sold, amount, equipment age |

The clock on the board follows your computer. To plan tomorrow the evening before, set it to the
start of the day.

## How it decides

Everything is put in dollars, so that one thing can be weighed against another:

- **Likely sales.** From the finished jobs: how often this person sells on this kind of job, and for
  how much. Old equipment is counted apart from new. Someone with few jobs is pulled towards the
  shop's average, so three lucky sales don't make a star.
- **Driving, lateness and overtime**, at rates you set under Shop. Being late to an urgent job counts
  three times.
- **Keeping things as they are.** Moving a job that already has someone costs $40, and sending back
  whoever the customer knows is worth $200.

Nobody is sent to work they aren't trained for, and jobs that are under way, done or held by the
dispatcher are never moved. The planner fills the board, then repeatedly pulls some jobs out and puts
them back better. The same day always gets the same plan.

Changes that depend on each other come as one suggestion. Suggestions never depend on one another,
so any of them can be taken alone.

## How good is it

**On published routing problems.** On Solomon's 56 test problems of 100 customers each, no customer is
left out. It uses 428 vehicles where the best known answers use 405 (5.7% more) and drives 2.6%
further, in 3 seconds a problem. Get the files from [SINTEF](https://www.sintef.no/projectweb/top/vrptw/100-customers/),
then `node scripts/bench.ts <folder>`.

**On made-up days.** `node scripts/compare.ts` plans 40 days of 30 jobs for 8 technicians and scores
them by sale odds the planner never sees. Per day:

| | Sales | Jobs placed | Driving | Late |
|---|---|---|---|---|
| By hand: urgent first, closest person who can make it | $18,418 | 29.1 | 12.6 h | 543 min |
| callout | $19,221 | 29.4 | 12.7 h | 383 min |

That is 4% more sales and 29% less lateness, and it sold more on 32 of the 40 days. The days and the
odds are invented, so this shows that the planner does what it is built to do. It says nothing about
what a real shop would gain.

A day of 120 jobs and 32 technicians takes about 2 seconds, in the background.

## What to know before relying on it

- Drive times are straight lines between ZIP code centres plus 30%, at a speed you set. There is no
  traffic and no street map.
- Sales records are only as fair as the jobs people were given. Someone who always got the big jobs
  will look better than they are, and will keep getting them.
- Reading calls and checking bookings is done by looking for words, in English. It fills in a form for
  a person to check.
- It doesn't connect to ServiceTitan, Housecall Pro or Jobber. Files go in and a file comes out, and
  the column names have not been tried against real exports from them.
- One browser holds one day. Two dispatchers can't share a board.

## Development

```
npm test                          # planner, files, calls
npm run typecheck
npm run build && npm run e2e      # a dispatcher's day in real Chrome
```

`src/core/solve.ts` is the route planner and knows nothing about plumbing; `src/core/plan.ts` puts the
shop's rules on top. `web/public/zips.txt` comes from the Census Bureau's public
[2025 gazetteer](https://www.census.gov/geographies/reference-files/time-series/geo/gazetteer-files.html)
through `scripts/zips.ts`.

MIT license.
