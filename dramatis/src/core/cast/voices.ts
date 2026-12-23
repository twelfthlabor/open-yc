// Picks a voice for each character from Kokoro's English voices, best-rated first.
import type { CastMember, Gender } from "../types.ts";
import { NARRATOR } from "./attribute.ts";

const FEMALE = ["af_bella", "bf_emma", "af_nicole", "af_aoede", "af_kore", "af_sarah", "bf_isabella", "af_nova", "af_alloy", "af_sky", "bf_alice", "bf_lily", "af_jessica", "af_river"];
const MALE = ["am_fenrir", "am_michael", "am_puck", "bm_george", "bm_fable", "bm_lewis", "am_echo", "am_eric", "am_liam", "am_onyx", "bm_daniel", "am_adam"];

export const NARRATOR_VOICE = "af_heart";
export const ALL_VOICES = [NARRATOR_VOICE, ...FEMALE, ...MALE];
export const COLOR_COUNT = 8;

/** Speech speed for a shared voice, so two characters on one voice still sound a little different. */
export const SHARED_SPEEDS = [1, 0.93, 1.07, 0.88, 1.12];

export interface CastInput {
  name: string;
  gender: Gender;
  lines: number;
}

export interface CastedMember extends CastMember {
  speed: number;
}

export function castVoices(characters: CastInput[], narratorVoice = NARRATOR_VOICE): CastedMember[] {
  const used = new Map<string, number>([[narratorVoice, 1]]);
  const take = (pool: string[]): { voice: string; speed: number } => {
    const fresh = pool.find((v) => !used.has(v));
    const voice = fresh ?? [...pool].sort((a, b) => (used.get(a) ?? 0) - (used.get(b) ?? 0))[0];
    const times = used.get(voice) ?? 0;
    used.set(voice, times + 1);
    return { voice, speed: SHARED_SPEEDS[times % SHARED_SPEEDS.length] };
  };
  const ordered = [...characters].sort((a, b) => b.lines - a.lines);
  const out: CastedMember[] = [];
  let unknownTurn = 0;
  let color = 1;
  for (const c of ordered) {
    if (c.name === NARRATOR) {
      out.push({ ...c, voice: narratorVoice, speed: 1, color: 0 });
      continue;
    }
    // With unknown gender, alternate so that two unknowns in a scene do not sound alike.
    const pool = c.gender === "female" ? FEMALE : c.gender === "male" ? MALE : unknownTurn++ % 2 ? FEMALE : MALE;
    out.push({ ...c, ...take(pool), color: ((color++ - 1) % (COLOR_COUNT - 1)) + 1 });
  }
  if (!out.some((m) => m.name === NARRATOR)) out.unshift({ name: NARRATOR, gender: "unknown", lines: 0, voice: narratorVoice, speed: 1, color: 0 });
  return out;
}
