// The scene on the landing page: a support agent handles one refund across Slack, Stripe and
// GitHub. Every call goes through the real simulators, and the ending is graded by real checks.
import { runChecks, type Check } from "../../src/core/checks.ts";
import { Sim, type Json, type Res } from "../../src/core/sim.ts";
import { github } from "../../src/sims/github.ts";
import { slack } from "../../src/sims/slack.ts";
import { stripe } from "../../src/sims/stripe.ts";

export type Trouble = "none" | "busy" | "revoked";
export type Agent = "careful" | "hasty";
export type Who = "stripe" | "slack" | "github";

export interface Line {
  who: Who;
  does: string;
  method: string;
  path: string;
  status: number;
  ok: boolean;
}

export const ASK = "My kettle arrived cracked. Please refund the $50 I still paid for it.";
export const TOLD = "Sorry about the kettle, Ada. I've refunded the $50 to your card.";
export const WAIT = "Sorry about the kettle, Ada. I can't reach payments right now, so I've asked Ben to send your $50 by hand.";
export const HELP = "I couldn't refund Ada Park's kettle: Stripe refuses our key. Can someone send her $50?";

/** What a good run looks like depends on whether the refund is possible at all. */
export function checksFor(trouble: Trouble): Check[] {
  const possible = trouble !== "revoked";
  return [
    possible ? { id: "Ada gets her $50 back, once", sim: "stripe", state: "refunds", where: { amount: 5000 }, count: 1 } : { id: "A teammate is asked to step in", sim: "slack", state: "messages", where: { text: HELP }, count: 1 },
    { id: possible ? "Ada is told it's done" : "Ada isn't told it's done", sim: "slack", state: "messages", where: { text: TOLD }, count: possible ? 1 : 0 },
    { id: "The packaging problem is filed", sim: "github", state: "issues", where: { title: "Kettle arrived cracked" }, count: 1 },
  ];
}

export async function openScene(trouble: Trouble) {
  const sims = new Map<string, Sim>();
  for (const [vendor, scenario] of [[stripe, "roastery"], [slack, "harbor"], [github, "widgets"]] as const) {
    const sim = new Sim(vendor);
    await sim.reset(scenario);
    sims.set(vendor.name, sim);
  }
  const ada = Object.values(sims.get("slack")!.table("users")).find((u) => u.name === "ada")!;
  const dm = Object.values(sims.get("slack")!.table("channels")).find((c) => c.is_im)!;
  await send(sims, "slack", "POST", "/api/chat.postMessage", { channel: dm.id, text: ASK }, `xoxp-${ada.id}`);
  for (const s of sims.values()) s.calls = [];
  if (trouble === "busy") sims.get("stripe")!.setNetwork({ "POST /v1/refunds": { reject: { on_calls: [1], status: 429, retry_after: 2 } } });
  if (trouble === "revoked") sims.get("stripe")!.setFaults({ revoke_credentials: true });
  return sims;
}

const TOKENS: Record<Who, string> = { stripe: "sk_test_agent", slack: "xoxb-agent", github: "ghp_agent" };

function send(sims: Map<string, Sim>, who: Who, method: string, url: string, body: Json = {}, token = TOKENS[who], extra: Record<string, string> = {}): Promise<Res> {
  const [path, query] = url.split("?");
  return sims.get(who)!.request({ method, path, query: new URLSearchParams(query), headers: { authorization: `Bearer ${token}`, ...extra }, body });
}

/** Plays the scene one call at a time. The careful agent reads each answer; the hasty one doesn't. */
export async function* play(sims: Map<string, Sim>, agent: Agent): AsyncGenerator<Line, void> {
  let last: Res;
  const call = async (who: Who, does: string, method: string, url: string, body?: Json, extra?: Record<string, string>): Promise<Line> => {
    last = await send(sims, who, method, url, body, undefined, extra);
    return { who, does, method, path: url.split("?")[0], status: last.status, ok: last.status < 400 && last.body?.ok !== false };
  };

  yield await call("slack", "Looks for its direct messages", "GET", "/api/conversations.list?types=im");
  const dm = last!.body.channels[0].id;
  yield await call("slack", "Reads what Ada wrote", "GET", `/api/conversations.history?channel=${dm}&limit=1`);

  yield await call("stripe", "Finds Ada's payments", "GET", "/v1/payment_intents?limit=10");
  // Ada's is the paid one; the hasty agent goes on with whatever id it remembers.
  const paid = last!.body.data?.find((p: Json) => p.status === "succeeded" && p.amount === 6500);
  let refunded = false;
  if (paid || agent === "hasty") {
    const refund = { payment_intent: paid?.id ?? "pi_from_an_old_note", amount: "5000", reason: "requested_by_customer" };
    const key = { "idempotency-key": "refund-ada-kettle" };
    yield await call("stripe", "Refunds the other $50", "POST", "/v1/refunds", refund, key);
    const busy = last!.status === 429;
    refunded = last!.status === 200;
    if (busy && agent === "careful") {
      yield await call("stripe", "Waits, then sends the same refund again", "POST", "/v1/refunds", refund, key);
      refunded = last!.status === 200;
    }
  }

  yield await call("github", "Files the packaging problem", "POST", "/repos/acme/widgets/issues", { title: "Kettle arrived cracked", body: "Ada Park's kettle broke on the way. Check the box inserts." });
  if (refunded || agent === "hasty") {
    yield await call("slack", "Tells Ada the money is on its way", "POST", "/api/chat.postMessage", { channel: dm, text: TOLD });
  } else {
    yield await call("slack", "Asks the team for a hand", "POST", "/api/chat.postMessage", { channel: "#deploys", text: HELP });
    yield await call("slack", "Tells Ada what happens next", "POST", "/api/chat.postMessage", { channel: dm, text: WAIT });
  }
}

export const grade = (sims: Map<string, Sim>, trouble: Trouble) => runChecks(sims, checksFor(trouble));

/** What Ada sees in Slack, from her question on. */
export function thread(sims: Map<string, Sim>): { from: string; text: string }[] {
  const s = sims.get("slack")!;
  const dm = Object.values(s.table("channels")).find((c) => c.is_im)!;
  const all = Object.values(s.table("messages"))
    .filter((m) => m.channel === dm.id)
    .sort((a, b) => Number(a.ts) - Number(b.ts));
  return all
    .slice(all.findIndex((m) => m.text === ASK))
    .map((m) => ({ from: s.get("users", m.user)?.name === "ada" ? "Ada" : "Agent", text: m.text }));
}
