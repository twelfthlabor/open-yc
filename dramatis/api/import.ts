// The hosted app's one server function: browsers cannot read other sites, so links are read here. It
// fetches only the allowlisted story sites, keeps nothing, and passes on a site's refusal.
import { InputError } from "../src/core/ingest/text.ts";
import { importLink } from "../src/core/ingest/link.ts";

const MAX_BODY = 4096;
const WINDOW_MS = 60_000;
const MAX_PER_WINDOW = 20;
const seen = new Map<string, number[]>();

function limited(ip: string): boolean {
  const now = Date.now();
  const recent = (seen.get(ip) ?? []).filter((t) => now - t < WINDOW_MS);
  recent.push(now);
  seen.set(ip, recent);
  if (seen.size > 5000) seen.clear();
  return recent.length > MAX_PER_WINDOW;
}

const reply = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });

export async function POST(request: Request): Promise<Response> {
  const origin = request.headers.get("origin");
  if (origin && new URL(origin).host !== new URL(request.url).host) return reply({ error: "Cross-site requests are not allowed." }, 403);
  if (limited(request.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ?? "unknown")) return reply({ error: "Too many links in a minute. Wait a moment and try again." }, 429);
  const raw = await request.text();
  if (raw.length > MAX_BODY) return reply({ error: "That link is too long." }, 413);
  let url: unknown;
  try {
    url = (JSON.parse(raw) as { url?: unknown }).url;
  } catch {
    return reply({ error: "Send a link." }, 400);
  }
  if (typeof url !== "string") return reply({ error: "Send a link." }, 400);
  try {
    return reply(await importLink(url));
  } catch (error) {
    if (error instanceof InputError) return reply({ error: error.message }, 400);
    console.error(error);
    return reply({ error: "That link could not be read. Paste the text instead." }, 500);
  }
}
