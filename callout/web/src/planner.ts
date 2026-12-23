import { suggest } from "../../src/core/plan.ts";

/** A big shop takes a second or two to plan, so it happens here and the board stays usable. */
self.onmessage = (e) => self.postMessage(suggest(e.data.day, e.data.now));
