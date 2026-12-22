// The Slack simulator, driven only through the official @slack/web-api client.
import { createServer } from "node:http";
import { ErrorCode, WebClient } from "@slack/web-api";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { hmacHex } from "../src/core/sim.ts";
import { slack as vendor, SLACK_SIGNING_SECRET } from "../src/sims/slack.ts";
import { boot, ctl } from "./helpers.ts";

let env: Awaited<ReturnType<typeof boot>>;
const sim = () => env.sim("slack");
const client = (token = "xoxb-test", opts: Record<string, unknown> = {}) => new WebClient(token, { slackApiUrl: `${sim().baseUrl}/api/`, retryConfig: { retries: 0 }, ...opts });
let bot: WebClient;

const users = () => Object.values(sim().state.users) as { id: string; name: string }[];
const as = (name: string) => client(`xoxp-${users().find((u) => u.name === name)!.id}`);
const chan = (name: string) => (Object.values(sim().state.channels) as { id: string; name: string }[]).find((c) => c.name === name)!.id;

async function slackError(p: Promise<unknown>) {
  const e = (await p.catch((x) => x)) as { code: string; data: { error: string } };
  expect(e.code).toBe(ErrorCode.PlatformError);
  return e.data.error;
}

beforeAll(async () => {
  env = await boot([vendor], { slack: "harbor" });
  bot = client();
});
afterAll(() => env.close());
beforeEach(async () => {
  sim().forwards = [];
  sim().setNetwork({});
  await sim().reset("harbor");
});

describe("auth and users", () => {
  it("knows who each token is", async () => {
    const me = await bot.auth.test();
    expect(me.ok).toBe(true);
    expect(me.team).toBe("Harbor Labs");
    expect(me.bot_id).toMatch(/^B/);
    expect((await as("ada").auth.test()).user).toBe("ada");
    expect(await slackError(client("nope").auth.test())).toBe("invalid_auth");
    const res = await fetch(`${sim().baseUrl}/api/auth.test`, { method: "POST" });
    expect(await res.json()).toEqual({ ok: false, error: "not_authed" });
  });

  it("lists and looks up users with cursors", async () => {
    const first = await bot.users.list({ limit: 2 });
    expect(first.members).toHaveLength(2);
    const second = await bot.users.list({ limit: 10, cursor: first.response_metadata!.next_cursor });
    expect(second.members).toHaveLength(3);
    expect(second.response_metadata!.next_cursor).toBe("");
    expect((await bot.users.lookupByEmail({ email: "ben@harbor.example" })).user!.name).toBe("ben");
    expect(await slackError(bot.users.lookupByEmail({ email: "who@nowhere.example" }))).toBe("users_not_found");
    expect(await slackError(bot.users.info({ user: "U000" }))).toBe("user_not_found");
    expect(await slackError(bot.users.list({ cursor: "garbage" }))).toBe("invalid_cursor");
  });
});

describe("conversations", () => {
  it("hides private channels from non-members and enforces membership", async () => {
    const pub = await bot.conversations.list();
    expect(pub.channels!.map((c) => c.name)).toEqual(["general", "support", "deploys"]);
    const all = await as("ada").conversations.list({ types: "public_channel,private_channel" });
    expect(all.channels!.map((c) => c.name)).toContain("leadership");
    expect(await slackError(bot.conversations.info({ channel: chan("leadership") }))).toBe("channel_not_found");
    expect(await slackError(bot.conversations.history({ channel: chan("support") }))).toBe("not_in_channel");
    expect(await slackError(bot.chat.postMessage({ channel: chan("support"), text: "hi" }))).toBe("not_in_channel");
    await bot.conversations.join({ channel: chan("support") });
    const hist = await bot.conversations.history({ channel: chan("support") });
    expect(hist.messages!.map((m) => m.text)).toEqual(["Customer at Northwind says CSV export times out for files over 50 MB."]);
    expect(hist.messages![0].reply_count).toBe(2);
    const thread = await bot.conversations.replies({ channel: chan("support"), ts: hist.messages![0].ts! });
    expect(thread.messages).toHaveLength(3);
  });

  it("validates channel names and archived channels", async () => {
    expect(await slackError(bot.conversations.create({ name: "Has Spaces" }))).toBe("invalid_name_specials");
    expect(await slackError(bot.conversations.create({ name: "general" }))).toBe("name_taken");
    const made = await bot.conversations.create({ name: "incidents" });
    expect(made.channel!.is_member).toBe(true);
    await bot.conversations.archive({ channel: made.channel!.id! });
    expect(await slackError(bot.conversations.archive({ channel: made.channel!.id! }))).toBe("already_archived");
    expect(await slackError(bot.chat.postMessage({ channel: made.channel!.id!, text: "x" }))).toBe("is_archived");
    expect(await slackError(bot.conversations.archive({ channel: chan("general") }))).toBe("cant_archive_general");
  });

  it("invites people and reports who is already there", async () => {
    const ch = (await bot.conversations.create({ name: "launch" })).channel!.id!;
    const ada = users().find((u) => u.name === "ada")!.id;
    await bot.conversations.invite({ channel: ch, users: ada });
    expect(await slackError(bot.conversations.invite({ channel: ch, users: ada }))).toBe("already_in_channel");
    expect((await bot.conversations.members({ channel: ch })).members).toHaveLength(2);
  });
});

describe("chat", () => {
  it("posts, threads, edits, reacts and deletes", async () => {
    const posted = await bot.chat.postMessage({ channel: "#deploys", text: "Rolling back api v2.14.0" });
    expect(posted.ts).toMatch(/^\d+\.\d{6}$/);
    expect(posted.message!.bot_id).toMatch(/^B/);
    const reply = await as("ben").chat.postMessage({ channel: chan("deploys"), text: "ack", thread_ts: posted.ts });
    expect(reply.message!.thread_ts).toBe(posted.ts);
    expect(await slackError(as("ben").chat.update({ channel: chan("deploys"), ts: posted.ts!, text: "hijack" }))).toBe("cant_update_message");
    const edited = await bot.chat.update({ channel: chan("deploys"), ts: posted.ts!, text: "Rolled back api v2.14.0" });
    expect(edited.text).toBe("Rolled back api v2.14.0");
    await as("ada").reactions.add({ channel: chan("deploys"), timestamp: posted.ts!, name: "eyes" });
    expect(await slackError(as("ada").reactions.add({ channel: chan("deploys"), timestamp: posted.ts!, name: "eyes" }))).toBe("already_reacted");
    const r = await bot.reactions.get({ channel: chan("deploys"), timestamp: posted.ts! });
    expect((r.message as { reactions: unknown[] }).reactions).toEqual([{ name: "eyes", users: [expect.any(String)], count: 1 }]);
    expect(await slackError(bot.chat.postMessage({ channel: chan("deploys") } as never))).toBe("no_text");
    expect(await slackError(bot.chat.postMessage({ channel: chan("deploys"), text: "x", thread_ts: "1.000001" }))).toBe("thread_not_found");
    await bot.chat.delete({ channel: chan("deploys"), ts: posted.ts! });
    expect(await slackError(bot.chat.delete({ channel: chan("deploys"), ts: posted.ts! }))).toBe("message_not_found");
  });

  it("accepts Block Kit blocks and rejects malformed ones", async () => {
    const blocks = [{ type: "section", text: { type: "mrkdwn", text: "*Deploy* finished" } }];
    const res = await bot.chat.postMessage({ channel: chan("general"), text: "Deploy finished", blocks });
    expect(res.message!.blocks).toEqual(blocks);
    const raw = await fetch(`${sim().baseUrl}/api/chat.postMessage`, { method: "POST", headers: { authorization: "Bearer xoxb-x", "content-type": "application/x-www-form-urlencoded" }, body: "channel=general&blocks=%7Bnot-json" });
    expect((await raw.json()).error).toBe("invalid_blocks");
  });

  it("pages history newest first", async () => {
    for (let i = 0; i < 5; i++) await bot.chat.postMessage({ channel: chan("general"), text: `n${i}` });
    const a = await bot.conversations.history({ channel: chan("general"), limit: 3 });
    expect(a.messages!.map((m) => m.text)).toEqual(["n4", "n3", "n2"]);
    expect(a.has_more).toBe(true);
    const b = await bot.conversations.history({ channel: chan("general"), limit: 3, cursor: a.response_metadata!.next_cursor });
    expect(b.messages!.map((m) => m.text)).toEqual(["n1", "n0", "Morning all, standup moved to 10:30 today."]);
  });
});

describe("direct messages", () => {
  const id = (name: string) => users().find((u) => u.name === name)!.id;

  it("opens one conversation per person and keeps it private", async () => {
    const first = await bot.conversations.open({ users: id("cleo") });
    expect(first.channel).toEqual({ id: expect.stringMatching(/^D/) });
    const again = await bot.conversations.open({ users: id("cleo"), return_im: true });
    expect(again).toMatchObject({ no_op: true, already_open: true, channel: { id: first.channel!.id, is_im: true, user: id("cleo") } });
    // Cleo sees the same conversation, with the bot on the other side.
    const mine = await as("cleo").conversations.info({ channel: first.channel!.id! });
    expect(mine.channel).toMatchObject({ is_im: true, user: (await bot.auth.test()).user_id });
    expect(await slackError(as("ben").conversations.info({ channel: first.channel!.id! }))).toBe("channel_not_found");
    expect(await slackError(bot.conversations.open({} as never))).toBe("users_list_not_supplied");
    expect(await slackError(bot.conversations.open({ users: "U000" }))).toBe("user_not_found");
    expect(await slackError(bot.conversations.invite({ channel: first.channel!.id!, users: id("ben") }))).toBe("method_not_supported_for_channel_type");
  });

  it("posts to a user id, which lands in the DM", async () => {
    const sent = await bot.chat.postMessage({ channel: id("cleo"), text: "The fix is live" });
    expect(sent.channel).toMatch(/^D/);
    await as("cleo").chat.postMessage({ channel: sent.channel!, text: "Thanks!" });
    const hist = await bot.conversations.history({ channel: sent.channel! });
    expect(hist.messages!.map((m) => m.text)).toEqual(["Thanks!", "The fix is live"]);
    expect((await bot.conversations.list({ types: "im" })).channels!.map((c) => c.id)).toContain(sent.channel);
    expect((await bot.conversations.list()).channels!.map((c) => c.id)).not.toContain(sent.channel);
    expect((await as("ben").search.messages({ query: "fix is live" })).messages!.total).toBe(0);
    const events = (await ctl(sim(), "GET", "/events")).body as { data: { event: { channel_type: string } } }[];
    expect(events.at(-1)!.data.event.channel_type).toBe("im");
    expect(await slackError(bot.chat.postMessage({ channel: "U0NOBODY", text: "x" }))).toBe("channel_not_found");
    expect(await slackError(as("ada").conversations.close({ channel: sent.channel! }))).toBe("channel_not_found");
    expect(await as("cleo").conversations.close({ channel: sent.channel! })).toMatchObject({ ok: true });
    expect(await as("cleo").conversations.close({ channel: sent.channel! })).toMatchObject({ no_op: true, already_closed: true });
  });

  it("opens group DMs for the same set of people", async () => {
    const group = await bot.conversations.open({ users: `${id("ada")},${id("ben")}`, return_im: true });
    expect(group.channel).toMatchObject({ is_mpim: true, num_members: 3 });
    expect((await as("ben").conversations.open({ users: `${id("understudy-bot")},${id("ada")}` })).channel!.id).toBe(group.channel!.id);
    expect((await bot.conversations.list({ types: "mpim" })).channels).toHaveLength(1);
  });
});

describe("search", () => {
  it("needs a user token and respects channel visibility", async () => {
    expect(await slackError(bot.search.messages({ query: "export" }))).toBe("not_allowed_token_type");
    const found = await as("ada").search.messages({ query: "csv export in:#support" });
    expect(found.messages!.total).toBe(1);
    expect((await as("ada").search.messages({ query: "from:@ben" })).messages!.total).toBe(2);
  });
});

describe("faults and events", () => {
  it("returns 429 with Retry-After, which the client surfaces", async () => {
    await ctl(sim(), "POST", "/network", { profile: { "* /api/chat.postMessage": { reject: { on_calls: [1], status: 429, retry_after: 1 } } } });
    const strict = client("xoxb-test", { rejectRateLimitedCalls: true });
    const e = (await strict.chat.postMessage({ channel: chan("general"), text: "hi" }).catch((x) => x)) as { code: string; retryAfter: number };
    expect(e.code).toBe(ErrorCode.RateLimitedError);
    expect(e.retryAfter).toBe(1);
    expect((await strict.chat.postMessage({ channel: chan("general"), text: "hi" })).ok).toBe(true);
  });

  it("delivers signed Events API callbacks", async () => {
    const got: { headers: Record<string, unknown>; body: string }[] = [];
    const hook = createServer((req, res) => {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        got.push({ headers: req.headers, body });
        res.end("ok");
      });
    });
    await new Promise<void>((ok) => hook.listen(0, "127.0.0.1", ok));
    try {
      sim().forwards = [`http://127.0.0.1:${(hook.address() as { port: number }).port}/slack/events`];
      await as("cleo").chat.postMessage({ channel: chan("general"), text: "lunch?" });
      await ctl(sim(), "POST", "/settle");
      expect(got).toHaveLength(1);
      const envelope = JSON.parse(got[0].body);
      expect(envelope.type).toBe("event_callback");
      expect(envelope.event).toMatchObject({ type: "message", text: "lunch?", channel_name: "general" });
      const t = String(got[0].headers["x-slack-request-timestamp"]);
      expect(got[0].headers["x-slack-signature"]).toBe(`v0=${hmacHex(SLACK_SIGNING_SECRET, `v0:${t}:${got[0].body}`)}`);
    } finally {
      hook.close();
    }
  });
});
