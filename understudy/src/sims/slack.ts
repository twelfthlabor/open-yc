// A local, stateful stand-in for the Slack Web API, written from Slack's public method docs.
// Point @slack/web-api at it with new WebClient(token, { slackApiUrl: "<base>/api/" }).
//
// Tokens: any xoxb-… token acts as the workspace's bot. xoxp-<USER ID> acts as that person
// (xoxp- with an unknown id acts as the workspace owner), so tests can play the humans.
import { dispatch, hmacHex, type Json, type Req, type Res, type Route, type Sim, type Vendor } from "../core/sim.ts";

/** Signing secret for Events API deliveries to `--forward slack=URL`. */
export const SLACK_SIGNING_SECRET = "understudy_slack_signing_secret";

type C = { sim: Sim; b: Json; me: Json };

const ok = (body: Json = {}): Res => ({ status: 200, body: { ok: true, ...body } });
const no = (error: string, extra: Json = {}): Res => ({ status: 200, body: { ok: false, error, ...extra } });

function slackId(sim: Sim, prefix: string) {
  return sim.id(prefix, 10, "").toUpperCase();
}

function ts(sim: Sim) {
  return `${sim.nowSec()}.${String(sim.next("ts") % 1_000_000).padStart(6, "0")}`;
}

const num = (v: Json, d: number) => (v === undefined || v === "" ? d : Number(v));
const yes = (v: Json) => v === true || v === "true" || v === "1";

function decodeCursor(cursor: Json): number | undefined {
  if (!cursor) return 0;
  const m = /^next:(\d+)$/.exec(Buffer.from(String(cursor), "base64").toString());
  return m ? Number(m[1]) : undefined;
}

function page<T>(rows: T[], b: Json, def: number): { rows: T[]; next: string } {
  const limit = Math.max(1, Math.min(num(b.limit, def) || def, 1000));
  const start = decodeCursor(b.cursor) ?? 0;
  const next = start + limit < rows.length ? Buffer.from(`next:${start + limit}`).toString("base64") : "";
  return { rows: rows.slice(start, start + limit), next };
}

// ---------- lookups ----------

const team = (sim: Sim) => Object.values(sim.table("team"))[0];
const user = (sim: Sim, id: string) => sim.get("users", id);

function channel(c: C, ref: Json): Json | undefined {
  if (!ref) return undefined;
  const r = String(ref).replace(/^#/, "");
  const ch = c.sim.get("channels", r) ?? Object.values(c.sim.table("channels")).find((x) => x.name === r);
  // Private channels are invisible to people who aren't in them.
  if (ch && ch.is_private && !ch.members.includes(c.me.id)) return undefined;
  return ch;
}

function channelOut(ch: Json, me: Json) {
  const { members, ...rest } = ch;
  // A DM names the person on the other side, whoever is looking.
  if (ch.is_im) return { ...rest, user: members.find((m: string) => m !== me.id) ?? me.id };
  return { ...rest, is_member: members.includes(me.id), num_members: members.length };
}

const isDm = (ch?: Json) => !!ch && (ch.is_im || ch.is_mpim);

/** The DM (or group DM) between the caller and `others`; made on first use, one per set of people. */
function openDm(c: C, others: string[], create = true): { ch?: Json; existed: boolean } {
  const members = [...new Set([c.me.id, ...others])];
  const found = Object.values(c.sim.table("channels")).find((x) => isDm(x) && x.members.length === members.length && members.every((m) => x.members.includes(m)));
  if (found || !create) return { ch: found, existed: !!found };
  const im = members.length <= 2;
  const flags = { is_channel: false, is_group: !im, is_im: im, is_mpim: !im, is_private: true, is_archived: false, is_general: false, is_org_shared: false, is_open: true, created: c.sim.nowSec(), priority: 0 };
  const name = `mpdm-${members.map((m) => user(c.sim, m).name).join("--")}-1`;
  const ch = c.sim.put("channels", im ? { id: slackId(c.sim, "D"), ...flags, user: others[0], members } : { id: slackId(c.sim, "C"), name, name_normalized: name, ...flags, creator: c.me.id, topic: { value: "", creator: "", last_set: 0 }, purpose: { value: "Group messaging", creator: c.me.id, last_set: c.sim.nowSec() }, members });
  if (im) event(c.sim, "im_created", { user: others[0], channel: { id: ch.id } });
  return { ch, existed: false };
}

const message = (c: C, ch: Json, t: Json) => (t ? c.sim.get("messages", `${ch.id}:${t}`) : undefined);

function msgOut(m: Json) {
  const { id: _id, channel: _channel, ...rest } = m;
  return rest;
}

const permalink = (sim: Sim, ch: Json, t: string) => `https://${team(sim).domain}.slack.com/archives/${ch.id}/p${t.replace(".", "")}`;

/** Record an outbound event and deliver it, Events API style, to forwarded URLs. */
function event(sim: Sim, type: string, data: Json) {
  const envelope = { token: "understudy", team_id: team(sim)?.id, api_app_id: "A0UNDERSTUDY", event: { type, ...data, event_ts: data.ts ?? `${sim.nowSec()}.000000` }, type: "event_callback", event_id: slackId(sim, "Ev"), event_time: sim.nowSec() };
  sim.emit(
    type,
    envelope,
    sim.forwards.map((url) => ({
      url,
      headers: (body: string) => {
        const now = String(Math.floor(Date.now() / 1000));
        return { "x-slack-request-timestamp": now, "x-slack-signature": `v0=${hmacHex(SLACK_SIGNING_SECRET, `v0:${now}:${body}`)}` };
      },
    })),
  );
}

const parseUsers = (v: Json) =>
  String(v ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);

function blocksOf(v: Json) {
  if (v === undefined || v === "") return undefined;
  if (typeof v !== "string") return v;
  try {
    const parsed = JSON.parse(v);
    return Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function post(c: C, ch: Json, f: { text?: string; blocks?: Json; thread_ts?: string; reply_broadcast?: boolean }) {
  const t = ts(c.sim);
  if (isDm(ch)) ch.is_open = true;
  const msg: Json = { id: `${ch.id}:${t}`, channel: ch.id, type: "message", ts: t, user: c.me.id, text: f.text ?? "", team: team(c.sim).id };
  if (c.me.is_bot) msg.bot_id = c.me.profile.bot_id;
  if (f.blocks) msg.blocks = f.blocks;
  if (f.thread_ts) {
    msg.thread_ts = f.thread_ts;
    const parent = c.sim.get("messages", `${ch.id}:${f.thread_ts}`);
    parent.thread_ts = parent.ts;
    parent.reply_count = (parent.reply_count ?? 0) + 1;
    parent.reply_users = [...new Set([...(parent.reply_users ?? []), c.me.id])];
    parent.reply_users_count = parent.reply_users.length;
    parent.latest_reply = t;
    if (f.reply_broadcast) msg.subtype = "thread_broadcast";
  }
  c.sim.put("messages", msg);
  event(c.sim, "message", { channel: ch.id, channel_name: ch.name, user: c.me.id, text: msg.text, ts: t, thread_ts: msg.thread_ts, bot_id: msg.bot_id, channel_type: ch.is_im ? "im" : ch.is_mpim ? "mpim" : ch.is_private ? "group" : "channel" });
  return msg;
}

// ---------- methods ----------

const routes: Route<C>[] = [
  ["POST", "/api/api.test", (c) => ok({ args: c.b })],
  [
    "POST",
    "/api/auth.test",
    (c) => {
      const t = team(c.sim);
      return ok({ url: `https://${t.domain}.slack.com/`, team: t.name, user: c.me.name, team_id: t.id, user_id: c.me.id, ...(c.me.is_bot ? { bot_id: c.me.profile.bot_id } : {}), is_enterprise_install: false });
    },
  ],
  [
    "POST",
    "/api/team.info",
    (c) => {
      const { id, name, domain } = team(c.sim);
      return ok({ team: { id, name, domain, email_domain: "", icon: {} } });
    },
  ],

  // Users
  [
    "POST",
    "/api/users.list",
    (c) => {
      if (decodeCursor(c.b.cursor) === undefined) return no("invalid_cursor");
      const { rows, next } = page(Object.values(c.sim.table("users")), c.b, 1000);
      return ok({ members: rows, cache_ts: c.sim.nowSec(), response_metadata: { next_cursor: next } });
    },
  ],
  [
    "POST",
    "/api/users.info",
    (c) => {
      const u = c.b.user && user(c.sim, c.b.user);
      return u ? ok({ user: u }) : no("user_not_found");
    },
  ],
  [
    "POST",
    "/api/users.lookupByEmail",
    (c) => {
      const u = Object.values(c.sim.table("users")).find((x) => x.profile.email && x.profile.email === c.b.email);
      return u ? ok({ user: u }) : no("users_not_found");
    },
  ],

  // Conversations
  [
    "POST",
    "/api/conversations.list",
    (c) => {
      if (decodeCursor(c.b.cursor) === undefined) return no("invalid_cursor");
      const types = String(c.b.types || "public_channel").split(",");
      const rows = Object.values(c.sim.table("channels")).filter(
        (ch) => (isDm(ch) ? types.includes(ch.is_im ? "im" : "mpim") && ch.members.includes(c.me.id) : ch.is_private ? types.includes("private_channel") && ch.members.includes(c.me.id) : types.includes("public_channel")) && !(yes(c.b.exclude_archived) && ch.is_archived),
      );
      const { rows: slice, next } = page(rows, c.b, 100);
      return ok({ channels: slice.map((ch) => channelOut(ch, c.me)), response_metadata: { next_cursor: next } });
    },
  ],
  [
    "POST",
    "/api/conversations.info",
    (c) => {
      const ch = channel(c, c.b.channel);
      return ch ? ok({ channel: channelOut(ch, c.me) }) : no("channel_not_found");
    },
  ],
  [
    "POST",
    "/api/conversations.create",
    (c) => {
      const name = String(c.b.name ?? "");
      if (!name) return no("invalid_name_required");
      if (name.length > 80) return no("invalid_name_maxlength");
      if (!/^[a-z0-9_-]+$/.test(name)) return no("invalid_name_specials");
      if (Object.values(c.sim.table("channels")).some((x) => x.name === name)) return no("name_taken");
      const ch = c.sim.put("channels", newChannel(c.sim, name, c.me.id, yes(c.b.is_private), [c.me.id]));
      event(c.sim, "channel_created", { channel: { id: ch.id, name: ch.name, created: ch.created, creator: ch.creator } });
      return ok({ channel: channelOut(ch, c.me) });
    },
  ],
  [
    "POST",
    "/api/conversations.open",
    (c) => {
      const out = (ch: Json, existed: boolean) => {
        const reopened = existed && !ch.is_open;
        ch.is_open = true;
        const full = yes(c.b.return_im);
        return ok({ ...(full && existed && !reopened ? { no_op: true, already_open: true } : {}), channel: full ? channelOut(ch, c.me) : { id: ch.id } });
      };
      if (c.b.channel) {
        const ch = channel(c, c.b.channel);
        return isDm(ch) ? out(ch, true) : no("channel_not_found");
      }
      const ids = parseUsers(c.b.users).filter((id) => id !== c.me.id);
      if (!parseUsers(c.b.users).length) return no("users_list_not_supplied");
      if (ids.length > 8) return no("too_many_users");
      for (const id of ids) {
        const u = user(c.sim, id);
        if (!u) return no("user_not_found");
        if (u.deleted) return no("user_disabled");
      }
      const { ch, existed } = openDm(c, ids.length ? ids : [c.me.id], !yes(c.b.prevent_creation));
      return ch ? out(ch, existed) : no("channel_not_found");
    },
  ],
  [
    "POST",
    "/api/conversations.close",
    (c) => {
      const ch = channel(c, c.b.channel);
      if (!ch) return no("channel_not_found");
      if (!isDm(ch)) return no("method_not_supported_for_channel_type");
      if (!ch.is_open) return ok({ no_op: true, already_closed: true });
      ch.is_open = false;
      return ok();
    },
  ],
  [
    "POST",
    "/api/conversations.join",
    (c) => {
      const ch = channel(c, c.b.channel);
      if (!ch) return no("channel_not_found");
      if (ch.is_private) return no("method_not_supported_for_channel_type");
      if (ch.is_archived) return no("is_archived");
      if (ch.members.includes(c.me.id)) return ok({ channel: channelOut(ch, c.me), warning: "already_in_channel", response_metadata: { warnings: ["already_in_channel"] } });
      ch.members.push(c.me.id);
      event(c.sim, "member_joined_channel", { channel: ch.id, user: c.me.id });
      return ok({ channel: channelOut(ch, c.me) });
    },
  ],
  [
    "POST",
    "/api/conversations.leave",
    (c) => {
      const ch = channel(c, c.b.channel);
      if (!ch) return no("channel_not_found");
      if (ch.is_general) return no("cant_leave_general");
      if (!ch.members.includes(c.me.id)) return ok({ not_in_channel: true });
      ch.members = ch.members.filter((m: string) => m !== c.me.id);
      return ok();
    },
  ],
  [
    "POST",
    "/api/conversations.invite",
    (c) => {
      const ch = channel(c, c.b.channel);
      if (!ch) return no("channel_not_found");
      if (ch.is_archived) return no("is_archived");
      if (!ch.members.includes(c.me.id)) return no("not_in_channel");
      const ids = parseUsers(c.b.users);
      if (!ids.length) return no("no_user");
      if (ids.includes(c.me.id)) return no("cant_invite_self");
      for (const id of ids) {
        if (!user(c.sim, id)) return no("user_not_found");
        if (ch.members.includes(id)) return no("already_in_channel", { errors: [{ user: id, ok: false, error: "already_in_channel" }] });
      }
      ch.members.push(...ids);
      for (const id of ids) event(c.sim, "member_joined_channel", { channel: ch.id, user: id, inviter: c.me.id });
      return ok({ channel: channelOut(ch, c.me) });
    },
  ],
  [
    "POST",
    "/api/conversations.kick",
    (c) => {
      const ch = channel(c, c.b.channel);
      if (!ch) return no("channel_not_found");
      if (!ch.members.includes(c.me.id)) return no("not_in_channel");
      if (!user(c.sim, c.b.user)) return no("user_not_found");
      if (c.b.user === c.me.id) return no("cant_kick_self");
      if (!ch.members.includes(c.b.user)) return no("not_in_channel");
      ch.members = ch.members.filter((m: string) => m !== c.b.user);
      return ok();
    },
  ],
  [
    "POST",
    "/api/conversations.archive",
    (c) => {
      const ch = channel(c, c.b.channel);
      if (!ch) return no("channel_not_found");
      if (ch.is_archived) return no("already_archived");
      if (ch.is_general) return no("cant_archive_general");
      if (!ch.members.includes(c.me.id)) return no("not_in_channel");
      ch.is_archived = true;
      event(c.sim, "channel_archive", { channel: ch.id, user: c.me.id });
      return ok();
    },
  ],
  [
    "POST",
    "/api/conversations.unarchive",
    (c) => {
      const ch = channel(c, c.b.channel);
      if (!ch) return no("channel_not_found");
      if (!ch.is_archived) return no("not_archived");
      ch.is_archived = false;
      return ok();
    },
  ],
  [
    "POST",
    "/api/conversations.setTopic",
    (c) => {
      const ch = channel(c, c.b.channel);
      if (!ch) return no("channel_not_found");
      if (ch.is_archived) return no("is_archived");
      if (!ch.members.includes(c.me.id)) return no("not_in_channel");
      const topic = String(c.b.topic ?? "");
      if (topic.length > 250) return no("too_long");
      ch.topic = { value: topic, creator: c.me.id, last_set: c.sim.nowSec() };
      return ok({ channel: channelOut(ch, c.me) });
    },
  ],
  [
    "POST",
    "/api/conversations.members",
    (c) => {
      const ch = channel(c, c.b.channel);
      if (!ch) return no("channel_not_found");
      if (decodeCursor(c.b.cursor) === undefined) return no("invalid_cursor");
      const { rows, next } = page(ch.members as string[], c.b, 100);
      return ok({ members: rows, response_metadata: { next_cursor: next } });
    },
  ],
  [
    "POST",
    "/api/conversations.history",
    (c) => {
      const ch = channel(c, c.b.channel);
      if (!ch) return no("channel_not_found");
      if (!ch.members.includes(c.me.id)) return no("not_in_channel");
      if (decodeCursor(c.b.cursor) === undefined) return no("invalid_cursor");
      const oldest = c.b.oldest ? Number(c.b.oldest) : -Infinity;
      const latest = c.b.latest ? Number(c.b.latest) : Infinity;
      const inclusive = yes(c.b.inclusive);
      const rows = Object.values(c.sim.table("messages"))
        .filter((m) => m.channel === ch.id && (!m.thread_ts || m.thread_ts === m.ts || m.subtype === "thread_broadcast"))
        .filter((m) => {
          const t = Number(m.ts);
          return inclusive ? t >= oldest && t <= latest : t > oldest && t < latest;
        })
        .sort((a, b) => Number(b.ts) - Number(a.ts));
      const { rows: slice, next } = page(rows, c.b, 100);
      return ok({ messages: slice.map(msgOut), has_more: !!next, pin_count: 0, response_metadata: { next_cursor: next } });
    },
  ],
  [
    "POST",
    "/api/conversations.replies",
    (c) => {
      const ch = channel(c, c.b.channel);
      if (!ch) return no("channel_not_found");
      if (!ch.members.includes(c.me.id)) return no("not_in_channel");
      const parent = message(c, ch, c.b.ts);
      if (!parent) return no("thread_not_found");
      const root = parent.thread_ts ?? parent.ts;
      const rows = Object.values(c.sim.table("messages"))
        .filter((m) => m.channel === ch.id && (m.ts === root || m.thread_ts === root))
        .sort((a, b) => Number(a.ts) - Number(b.ts));
      const { rows: slice, next } = page(rows, c.b, 1000);
      return ok({ messages: slice.map(msgOut), has_more: !!next, response_metadata: { next_cursor: next } });
    },
  ],

  // Chat
  [
    "POST",
    "/api/chat.postMessage",
    (c) => {
      // A user id as the channel means the DM with that person.
      const to = user(c.sim, String(c.b.channel ?? ""));
      if (to?.is_bot && c.me.is_bot) return no("cannot_dm_bot");
      const ch = to && !to.deleted ? openDm(c, [to.id]).ch : channel(c, c.b.channel);
      if (!ch) return no("channel_not_found");
      if (ch.is_archived) return no("is_archived");
      const blocks = blocksOf(c.b.blocks);
      if (blocks === null) return no("invalid_blocks");
      if (!c.b.text && !blocks && !c.b.attachments) return no("no_text");
      if (String(c.b.text ?? "").length > 40_000) return no("msg_too_long");
      if (!ch.members.includes(c.me.id)) return no("not_in_channel");
      let thread: string | undefined;
      if (c.b.thread_ts) {
        const parent = message(c, ch, c.b.thread_ts);
        if (!parent) return no("thread_not_found");
        thread = parent.thread_ts ?? parent.ts;
      }
      const msg = post(c, ch, { text: c.b.text, blocks, thread_ts: thread, reply_broadcast: yes(c.b.reply_broadcast) });
      return ok({ channel: ch.id, ts: msg.ts, message: msgOut(msg) });
    },
  ],
  [
    "POST",
    "/api/chat.update",
    (c) => {
      const ch = channel(c, c.b.channel);
      if (!ch) return no("channel_not_found");
      const m = message(c, ch, c.b.ts);
      if (!m) return no("message_not_found");
      if (m.user !== c.me.id) return no("cant_update_message");
      const blocks = blocksOf(c.b.blocks);
      if (blocks === null) return no("invalid_blocks");
      if (c.b.text === undefined && !blocks) return no("no_text");
      if (c.b.text !== undefined) m.text = c.b.text;
      if (blocks) m.blocks = blocks;
      m.edited = { user: c.me.id, ts: ts(c.sim) };
      event(c.sim, "message_changed", { channel: ch.id, channel_name: ch.name, subtype: "message_changed", message: msgOut(m), ts: m.edited.ts });
      return ok({ channel: ch.id, ts: m.ts, text: m.text, message: msgOut(m) });
    },
  ],
  [
    "POST",
    "/api/chat.delete",
    (c) => {
      const ch = channel(c, c.b.channel);
      if (!ch) return no("channel_not_found");
      const m = message(c, ch, c.b.ts);
      if (!m) return no("message_not_found");
      if (m.user !== c.me.id && !c.me.is_admin) return no("cant_delete_message");
      delete c.sim.table("messages")[m.id];
      event(c.sim, "message_deleted", { channel: ch.id, channel_name: ch.name, subtype: "message_deleted", deleted_ts: m.ts });
      return ok({ channel: ch.id, ts: m.ts });
    },
  ],
  [
    "POST",
    "/api/chat.getPermalink",
    (c) => {
      const ch = channel(c, c.b.channel);
      if (!ch) return no("channel_not_found");
      const m = message(c, ch, c.b.message_ts);
      if (!m) return no("message_not_found");
      return ok({ channel: ch.id, permalink: permalink(c.sim, ch, m.ts) });
    },
  ],

  // Reactions
  [
    "POST",
    "/api/reactions.add",
    (c) => {
      const ch = channel(c, c.b.channel);
      if (!ch) return no("channel_not_found");
      const m = message(c, ch, c.b.timestamp);
      if (!m) return no("message_not_found");
      const name = String(c.b.name ?? "").replace(/^:|:$/g, "");
      if (!/^[a-z0-9_+'-]+$/.test(name)) return no("invalid_name");
      m.reactions ??= [];
      let r = m.reactions.find((x: Json) => x.name === name);
      if (r?.users.includes(c.me.id)) return no("already_reacted");
      if (!r) m.reactions.push((r = { name, users: [], count: 0 }));
      r.users.push(c.me.id);
      r.count = r.users.length;
      event(c.sim, "reaction_added", { user: c.me.id, reaction: name, item: { type: "message", channel: ch.id, ts: m.ts }, item_user: m.user });
      return ok();
    },
  ],
  [
    "POST",
    "/api/reactions.remove",
    (c) => {
      const ch = channel(c, c.b.channel);
      if (!ch) return no("channel_not_found");
      const m = message(c, ch, c.b.timestamp);
      if (!m) return no("message_not_found");
      const name = String(c.b.name ?? "").replace(/^:|:$/g, "");
      const r = m.reactions?.find((x: Json) => x.name === name);
      if (!r || !r.users.includes(c.me.id)) return no("no_reaction");
      r.users = r.users.filter((u: string) => u !== c.me.id);
      r.count = r.users.length;
      if (!r.count) m.reactions = m.reactions.filter((x: Json) => x !== r);
      return ok();
    },
  ],
  [
    "POST",
    "/api/reactions.get",
    (c) => {
      const ch = channel(c, c.b.channel);
      if (!ch) return no("channel_not_found");
      const m = message(c, ch, c.b.timestamp);
      if (!m) return no("message_not_found");
      return ok({ type: "message", channel: ch.id, message: msgOut(m) });
    },
  ],

  // Search needs a user token, as in Slack.
  [
    "POST",
    "/api/search.messages",
    (c) => {
      if (c.me.is_bot) return no("not_allowed_token_type");
      const raw = String(c.b.query ?? "").trim();
      if (!raw) return no("no_query");
      let inCh: string | undefined;
      let from: string | undefined;
      const words = raw
        .replace(/\bin:#?([\w-]+)/g, (_, n) => ((inCh = n), ""))
        .replace(/\bfrom:@?([\w.-]+)/g, (_, n) => ((from = n), ""));
      const terms = words.toLowerCase().split(/\s+/).filter(Boolean);
      const visible = new Map(Object.values(c.sim.table("channels")).filter((ch) => !ch.is_private || ch.members.includes(c.me.id)).map((ch) => [ch.id, ch]));
      const fromUser = from && Object.values(c.sim.table("users")).find((u) => u.name === from || u.id === from);
      const matches = Object.values(c.sim.table("messages"))
        .filter((m) => {
          const ch = visible.get(m.channel);
          if (!ch || (inCh && ch.name !== inCh && ch.id !== inCh)) return false;
          if (from && (!fromUser || m.user !== fromUser.id)) return false;
          const text = String(m.text).toLowerCase();
          return terms.every((t) => text.includes(t));
        })
        .sort((a, b) => Number(b.ts) - Number(a.ts));
      const count = Math.max(1, Math.min(num(c.b.count, 20), 100));
      const pg = Math.max(1, num(c.b.page, 1));
      const slice = matches.slice((pg - 1) * count, pg * count).map((m) => {
        const ch = visible.get(m.channel)!;
        return { type: "message", iid: m.id, channel: { id: ch.id, name: ch.name ?? channelOut(ch, c.me).user, is_private: ch.is_private, is_im: !!ch.is_im, is_mpim: !!ch.is_mpim }, user: m.user, username: user(c.sim, m.user)?.name, ts: m.ts, text: m.text, permalink: permalink(c.sim, ch, m.ts) };
      });
      return ok({ query: raw, messages: { total: matches.length, matches: slice, paging: { count, total: matches.length, page: pg, pages: Math.ceil(matches.length / count) } } });
    },
  ],
];

const NOT_FOR_DMS = new Set(["join", "leave", "invite", "kick", "archive", "unarchive", "setTopic"].map((m) => `conversations.${m}`));

function newChannel(sim: Sim, name: string, creator: string, priv: boolean, members: string[]) {
  return {
    id: slackId(sim, priv ? "G" : "C"),
    name,
    name_normalized: name,
    is_channel: !priv,
    is_group: false,
    is_im: false,
    is_mpim: false,
    is_private: priv,
    is_archived: false,
    is_general: name === "general",
    created: sim.nowSec(),
    creator,
    topic: { value: "", creator: "", last_set: 0 },
    purpose: { value: "", creator: "", last_set: 0 },
    members,
  };
}

function person(sim: Sim, name: string, real: string, email: string, extra: Json = {}) {
  return sim.put("users", {
    id: slackId(sim, "U"),
    team_id: team(sim).id,
    name,
    real_name: real,
    deleted: false,
    is_admin: false,
    is_owner: false,
    is_bot: false,
    tz: "America/Los_Angeles",
    profile: { real_name: real, display_name: name, email, image_72: "" },
    ...extra,
  });
}

/** The person (or bot) a token acts as, or Slack's auth error. */
function actor(sim: Sim, req: Req, b: Json): Json {
  let token = String(req.headers.authorization ?? "").replace(/^Bearer\s+/i, "");
  if (!token) token = String(b.token ?? "");
  if (!token) return undefined;
  const users = Object.values(sim.table("users"));
  if (token.startsWith("xoxb-")) return users.find((u) => u.is_bot) ?? null;
  if (token.startsWith("xoxp-")) {
    const id = token.slice(5).toUpperCase();
    return users.find((u) => u.id === id && !u.is_bot) ?? users.find((u) => u.is_owner) ?? null;
  }
  return null;
}

function workspace(sim: Sim, name: string, domain: string) {
  sim.put("team", { id: slackId(sim, "T"), name, domain });
  const owner = person(sim, "owner", "Workspace Owner", "owner@example.com", { is_admin: true, is_owner: true });
  const bot = person(sim, "understudy-bot", "understudy bot", "", { is_bot: true, profile: { real_name: "understudy bot", display_name: "understudy-bot", bot_id: slackId(sim, "B"), image_72: "" } });
  sim.put("channels", newChannel(sim, "general", owner.id, false, [owner.id, bot.id]));
  return { owner, bot };
}

export const slack: Vendor = {
  name: "slack",
  title: "Slack",
  defaultPort: 4012,
  connect: (url) => `new WebClient("xoxb-understudy", { slackApiUrl: "${url}/api/" })`,
  parseBody(raw, type) {
    if (!raw) return {};
    if (type.includes("json")) return JSON.parse(raw);
    return Object.fromEntries(new URLSearchParams(raw));
  },
  handle(req, sim) {
    if (!req.path.startsWith("/api/")) return { status: 404, body: "Not Found" };
    const b = { ...Object.fromEntries(req.query), ...(req.body ?? {}) };
    const me = actor(sim, req, b);
    if (req.path !== "/api/api.test") {
      if (me === undefined) return no("not_authed");
      if (me === null) return no("invalid_auth");
    }
    if (NOT_FOR_DMS.has(req.path.slice(5)) && isDm(channel({ sim, b, me }, b.channel))) return no("method_not_supported_for_channel_type");
    // Slack takes GET or POST for read methods; both go through one table.
    return dispatch(routes, "POST", req.path, { sim, b, me }) ?? no("unknown_method");
  },
  pageParam: { name: "limit", default: 100 },
  rateLimit: { requests: 50, perMs: 60_000, status: 429, note: "Slack's Tier 3, about 50 requests per minute" },
  rejected(status) {
    // Slack reports auth failures in an HTTP 200 body, like every other error.
    if (status === 401) return { status: 200, body: { ok: false, error: "token_revoked" } };
    if (status === 429) return { status, body: { ok: false, error: "ratelimited" }, headers: { "retry-after": "1" } };
    return { status, body: { ok: false, error: status >= 500 ? "internal_error" : "invalid_request" } };
  },
  scenarios: {
    empty: {
      description: "A workspace with an owner, the bot and #general.",
      load(sim) {
        workspace(sim, "Understudy", "understudy");
      },
    },
    harbor: {
      description: "Harbor Labs: 3 teammates, the owner and the bot; #general, #support (bot not invited), #deploys and a private #leadership, with a support thread and a DM from Ada to the bot.",
      load(sim) {
        const { owner, bot } = workspace(sim, "Harbor Labs", "harborlabs");
        const ada = person(sim, "ada", "Ada Park", "ada@harbor.example");
        const ben = person(sim, "ben", "Ben Ortiz", "ben@harbor.example");
        const cleo = person(sim, "cleo", "Cleo Hart", "cleo@harbor.example");
        const general = Object.values(sim.table("channels"))[0];
        general.members.push(ada.id, ben.id, cleo.id);
        general.topic = { value: "Company-wide announcements", creator: owner.id, last_set: sim.nowSec() };
        const support = sim.put("channels", newChannel(sim, "support", ada.id, false, [ada.id, ben.id, cleo.id]));
        const deploys = sim.put("channels", newChannel(sim, "deploys", ben.id, false, [ben.id, bot.id, ada.id]));
        sim.put("channels", newChannel(sim, "leadership", owner.id, true, [owner.id, ada.id]));
        const say = (who: Json, ch: Json, text: string, thread?: Json) => {
          sim.clock += 60_000;
          return post({ sim, b: {}, me: who }, ch, { text, thread_ts: thread?.ts });
        };
        say(owner, general, "Welcome to Harbor Labs! Say hi in here.");
        say(ada, general, "Morning all, standup moved to 10:30 today.");
        const ticket = say(cleo, support, "Customer at Northwind says CSV export times out for files over 50 MB.");
        say(ben, support, "I can reproduce it, looks like the 30s gateway timeout.", ticket);
        say(cleo, support, "Thanks, I'll tell them a fix is coming this week.", ticket);
        say(ben, deploys, "Deployed api v2.14.0 to production.");
        say(bot, deploys, "Smoke tests passed for api v2.14.0.");
        say(ada, openDm({ sim, b: {}, me: ada }, [bot.id]).ch, "Can you tell me here when the next deploy goes out?");
      },
    },
  },
};
