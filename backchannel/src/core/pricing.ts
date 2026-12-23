// Estimated $ cost of agent token usage, at API list prices (USD per million tokens).
//
// Same table as aiwarden's (open-yc/aiwarden/src/aiwarden/pricing.py), same caveats:
// - Anthropic entries marked verified were read on PRICES_AS_OF from
//   https://platform.claude.com/docs/en/about-claude/pricing. Cache writes cost 1.25x input for the
//   5-minute TTL and 2x input for the 1-hour TTL; cache reads cost 0.1x input unless listed. Fast
//   mode doubles every price. US-only inference (1.1x) is not applied.
// - OpenAI and Google entries marked verified were read the same day from
//   https://developers.openai.com/api/docs/pricing and https://ai.google.dev/gemini-api/docs/pricing.
//   Gemini 3.8 and 3.6 Flash cost half of the listed price until 31 December 2026.
// - Entries marked false are no longer on those pages and come from memory; the usage view says so.
// - A Claude Max or ChatGPT plan is not billed per token, so read these as "what this usage would
//   cost on the API". Models missing from the table are reported as unpriced, never as $0.
import type { Provider } from "./types.ts";

export const PRICES_AS_OF = "2026-12-22";

export interface Price {
  input: number;
  output: number;
  cacheRead: number;
  verified: boolean;
  long?: { over: number; input: number; output: number };
}

// model id prefix -> [input, output, cacheRead | null, verified]
const TABLE: Record<string, [number, number, number | null, boolean]> = {
  "claude-fable-5-2": [8.0, 40.0, 0.2, true],
  "claude-mythos-5-2": [8.0, 40.0, 0.2, true],
  "claude-fable-5-1": [10.0, 50.0, 0.25, true],
  "claude-mythos-5-1": [10.0, 50.0, 0.25, true],
  "claude-fable-5": [10.0, 50.0, null, true],
  "claude-mythos-5": [10.0, 50.0, null, true],
  "claude-opus-5-6": [4.0, 20.0, 0.2, true],
  "claude-opus-5-5": [4.0, 20.0, 0.2, true],
  "claude-opus-5": [5.0, 25.0, null, true],
  "claude-opus-4-8": [5.0, 25.0, null, true],
  "claude-opus-4-7": [5.0, 25.0, null, true],
  "claude-opus-4-6": [5.0, 25.0, null, true],
  "claude-opus-4-5": [5.0, 25.0, null, true],
  "claude-opus-4-1": [15.0, 75.0, null, true],
  "claude-opus-4": [15.0, 75.0, null, true],
  "claude-sonnet-5-6": [2.0, 10.0, 0.1, true],
  "claude-sonnet-5-5": [2.0, 10.0, 0.1, true],
  "claude-sonnet-5": [2.0, 10.0, null, true],
  "claude-sonnet-4-6": [3.0, 15.0, null, true],
  "claude-sonnet-4-5": [3.0, 15.0, null, true],
  "claude-sonnet-4": [3.0, 15.0, null, true],
  "claude-haiku-5-5": [0.1, 0.5, null, true], // see LONG_PROMPT
  "claude-haiku-4-5": [1.0, 5.0, null, true],
  "claude-3-5-haiku": [0.8, 4.0, null, false],
  "gpt-6.3-astra": [8.0, 40.0, 0.4, true],
  "gpt-6.2-astra": [8.0, 40.0, 0.4, true],
  "gpt-6.2-sol": [2.0, 10.0, 0.1, true],
  "gpt-6.1-sol": [2.0, 10.0, 0.1, true],
  "gpt-6.1-terra": [1.0, 5.0, 0.05, true],
  "gpt-6-astra": [10.0, 50.0, 1.0, true],
  "gpt-6-sol": [2.0, 10.0, 0.2, true],
  "gpt-6-luna": [0.1, 0.5, 0.01, true],
  "gpt-5.6-sol": [5.0, 30.0, 0.5, true],
  "gpt-5.6-terra": [2.0, 12.0, 0.2, true],
  "gpt-5.6-luna": [0.2, 1.2, 0.02, true],
  "gpt-5.5-pro": [30.0, 180.0, 30.0, true],
  "gpt-5.5": [5.0, 30.0, 0.5, true],
  "gpt-5.4-pro": [30.0, 180.0, 30.0, true],
  "gpt-5.4-mini": [0.75, 4.5, 0.075, true],
  "gpt-5.4-nano": [0.2, 1.25, 0.02, true],
  "gpt-5.4": [2.5, 15.0, 0.25, true],
  "gpt-5.2-pro": [21.0, 168.0, 21.0, true],
  "gpt-5.2": [1.75, 14.0, 0.175, true],
  "gpt-5.1": [1.25, 10.0, 0.125, true],
  "gpt-4.1-mini": [0.4, 1.6, 0.1, true],
  "gpt-4.1": [2.0, 8.0, 0.5, true],
  "gpt-4o-mini": [0.15, 0.6, 0.075, true],
  "gpt-4o": [2.5, 10.0, 1.25, true],
  "gpt-5-codex": [1.25, 10.0, 0.125, false],
  "gpt-5-mini": [0.25, 2.0, 0.025, false],
  "gpt-5-nano": [0.05, 0.4, 0.005, false],
  "gpt-5": [1.25, 10.0, 0.125, false],
  o3: [2.0, 8.0, 0.5, false],
  "gemini-4-carbon": [4.0, 20.0, 0.2, true],
  "gemini-4-neon": [3.0, 15.0, 0.15, true],
  "gemini-4-hydrogen": [1.5, 7.5, 0.075, true],
  "gemini-helium": [1.5, 7.5, 0.075, true],
  "gemini-3.8-flash": [1.5, 7.5, 0.15, true],
  "gemini-3.6-flash": [1.5, 7.5, 0.15, true],
  "gemini-3.5-flash-lite": [0.3, 2.5, 0.03, true],
  "gemini-3.1-pro": [2.0, 12.0, 0.2, true],
  "gemini-3.1-flash-lite": [0.25, 1.5, 0.025, true],
  "gemini-3-flash": [0.5, 3.0, 0.05, true],
  "gemini-2.5-flash-lite": [0.1, 0.4, 0.01, true],
  "gemini-2.5-pro": [1.25, 10.0, 0.31, false],
  "gemini-2.5-flash": [0.3, 2.5, 0.075, false],
};

function norm(model: string): string {
  return model
    .trim()
    .toLowerCase()
    .replace(/^(anthropic\.|us\.anthropic\.|models\/|openai\/|google\/)/, "")
    .replace(/^(claude-.*\d)\.(\d)/, "$1-$2") // GitHub Copilot writes claude-opus-4.6
    .replace(/-v\d+(:\d+)?$/, "")
    .replace(/(-\d{8}|@\d{8}|-latest)$/, "");
}

// Some models cost more for a request with a long prompt, cached part included.
const OPENAI_LONG = { over: 272_000, input: 2, output: 1.5 };
const LONG_PROMPT: Record<string, { over: number; input: number; output: number }> = {
  "claude-haiku-5-5": { over: 100_000, input: 5, output: 5 },
  "gemini-3.1-pro": { over: 200_000, input: 2, output: 1.5 },
  "gpt-6.3-astra": OPENAI_LONG,
  "gpt-6.2-astra": OPENAI_LONG,
  "gpt-6.2-sol": OPENAI_LONG,
  "gpt-6.1-sol": OPENAI_LONG,
  "gpt-6.1-terra": OPENAI_LONG,
  "gpt-6-astra": OPENAI_LONG,
  "gpt-6-sol": OPENAI_LONG,
  "gpt-6-luna": OPENAI_LONG,
  "gpt-5.6-sol": OPENAI_LONG,
  "gpt-5.6-terra": OPENAI_LONG,
  "gpt-5.6-luna": OPENAI_LONG,
  "gpt-5.5-pro": OPENAI_LONG,
  "gpt-5.5": OPENAI_LONG,
  "gpt-5.4-pro": OPENAI_LONG,
  "gpt-5.4": OPENAI_LONG,
};

// Exact id first, then the longest table prefix that ends on a separator. A short number after the
// prefix is a newer version, so another model: claude-opus-5-7 must not take claude-opus-5's price.
export function priceFor(model: string | undefined): Price | null {
  if (!model) return null;
  const m = norm(model);
  let best: string | null = null;
  for (const k of Object.keys(TABLE)) {
    if (m === k || (m.startsWith(k) && "-:@".includes(m[k.length]) && !/^-\d{1,2}(?!\d)/.test(m.slice(k.length)))) {
      if (!best || k.length > best.length) best = k;
    }
  }
  if (!best) return null;
  const [input, output, cr, verified] = TABLE[best];
  return { input, output, cacheRead: cr ?? input * 0.1, verified, long: LONG_PROMPT[best] };
}

export interface Tokens {
  input: number; // uncached input
  output: number;
  cacheRead: number;
  cacheWrite5m: number;
  cacheWrite1h: number;
  fast?: boolean;
}

/** The cost of one request. Prices can depend on its size, so do not pass a sum of several. */
export function costOf(model: string | undefined, t: Tokens): number | null {
  const p = priceFor(model);
  if (!p) return null;
  const long = p.long && t.input + t.cacheRead + t.cacheWrite5m + t.cacheWrite1h > p.long.over ? p.long : { input: 1, output: 1 };
  const prompt = t.input * p.input + t.cacheRead * p.cacheRead + t.cacheWrite5m * p.input * 1.25 + t.cacheWrite1h * p.input * 2;
  return ((t.fast ? 2 : 1) * (long.input * prompt + long.output * t.output * p.output)) / 1_000_000;
}

export function providerOf(model: string): Provider {
  const m = model.toLowerCase();
  if (m.includes("claude")) return "anthropic";
  if (/^(gpt|o\d|codex)/.test(m)) return "openai";
  if (m.includes("gemini")) return "google";
  return "other";
}
