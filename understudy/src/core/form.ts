// Decodes form bodies and query strings with bracket keys, the way Stripe and Slack clients send
// them: `metadata[plan]=pro`, `items[0][price]=price_1`, `expand[]=customer`.
import type { Json } from "./sim.ts";

export function decodeForm(raw: string | URLSearchParams): Record<string, Json> {
  const params = typeof raw === "string" ? new URLSearchParams(raw) : raw;
  const root: Json = {};
  for (const [key, value] of params) {
    const parts = key.replace(/\]/g, "").split("[");
    let node = root;
    for (let i = 0; i < parts.length; i++) {
      let part = parts[i];
      if (part === "") part = String(Object.keys(node).length);
      if (i === parts.length - 1) node[part] = value;
      else node = node[part] ??= {};
    }
  }
  return arrays(root);
}

/** Objects whose keys are exactly 0..n-1 become arrays. */
function arrays(v: Json): Json {
  if (v === null || typeof v !== "object") return v;
  const keys = Object.keys(v);
  for (const k of keys) v[k] = arrays(v[k]);
  if (keys.length && keys.every((k, i) => k === String(i))) return keys.map((k) => v[k]);
  return v;
}
