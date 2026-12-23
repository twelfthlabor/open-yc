# Parity

Against [what Fleety's public pages describe](RESEARCH.md).

| Fleety | callout | Where |
|---|---|---|
| Matches by skill, location, availability and close rate | Yes. Skill and shift are hard limits; drive time, lateness, overtime and likely sales are weighed in dollars | `src/core/plan.ts`, `src/core/value.ts` |
| Revenue potential, older equipment worth more | Yes, learned from the shop's own finished jobs | `src/core/value.ts` |
| Rebuilds the schedule as the day changes | Yes: someone off, a job running over, a new or canceled job, the clock moving on | `suggest` in `src/core/plan.ts` |
| Suggest, approve or adjust, apply | Yes. Each suggestion says why and what it changes, and can be taken alone, turned down or undone. Jobs can be dragged, sent or held by hand | `web/src/Suggestions.tsx`, `web/src/Board.tsx` |
| Says how the choice was made | Yes, for every job and every technician. Fleety's pages don't describe this | `candidates` in `src/core/plan.ts` |
| Checks bookings before dispatch | Yes: missing or unknown ZIP code, nobody trained for it, notes that don't match the job, equipment age missing or contradicted, window gone, booked twice, danger | `src/core/check.ts` |
| Reads the call | From a pasted transcript, by looking for words. It doesn't listen to audio | `src/core/intake.ts` |
| Grades calls and suggests what to say | Yes, five to seven checks a call | `src/core/intake.ts` |
| Sends back whoever made the sale | Yes, when the job names them | `KNOWN` in `src/core/plan.ts` |
| Messages to customers | Written for you to copy: on the way, running late, review request. Nothing is sent | `web/src/JobPanel.tsx` |
| Service areas and priorities | Priorities, yes. No drawn zones; distance does that job | `src/core/types.ts` |
| Works inside ServiceTitan, Housecall Pro, Jobber | No. CSV in and out | `src/core/load.ts` |
| Answers the phone | No. Needs a phone service | |
| Yelp and other leads | No. Needs accounts with each | |
| Seasonal campaigns | No | |
