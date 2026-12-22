// Reads OpenCode's SQLite database, read only, while OpenCode writes to it.
import { createRequire } from "node:module";
import type { DatabaseSync } from "node:sqlite";
import { newOpenCodeState, parseOpenCode } from "../core/opencode.ts";
import type { AgentEvent } from "../core/types.ts";

type Row = Record<string, any>;

export class OpenCodeReader {
  private db: DatabaseSync | null = null;
  private state = newOpenCodeState();
  private cursor: number;
  private version: unknown = null;
  private announced = new Map<string, string>(); // session -> title
  private loaded = new Set<string>(); // sessions whose earlier messages were read
  readonly path: string;

  constructor(path: string, sinceMs: number) {
    this.path = path;
    this.cursor = sinceMs;
  }

  get sessions(): number {
    return this.announced.size;
  }

  // New events since the last call. Never throws: a database that is missing, locked or laid out
  // differently gives no events and is tried again at the next poll.
  poll(): AgentEvent[] {
    try {
      const db = this.open();
      // Changes whenever another connection commits, so an idle OpenCode costs nothing.
      const version = db.prepare("pragma data_version").get()!.data_version;
      if (version === this.version) return [];
      const events = this.read(db);
      this.version = version;
      return events;
    } catch {
      this.close();
      return [];
    }
  }

  private open(): DatabaseSync {
    if (!this.db) {
      // Loaded here, so Node's "SQLite is experimental" warning shows only to people who use OpenCode.
      const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite") as typeof import("node:sqlite");
      this.db = new DatabaseSync(this.path, { readOnly: true });
      this.version = null;
    }
    return this.db;
  }

  private read(db: DatabaseSync): AgentEvent[] {
    const all = (sql: string, ...args: Array<string | number>) => db.prepare(sql).all(...args) as Row[];
    const sessions = new Map(all("select id, parent_id, directory, title, time_created from session").map((s) => [s.id as string, s]));
    const rootOf = (id: string): Row | undefined => {
      let s = sessions.get(id);
      for (let hops = 0; s?.parent_id && sessions.has(s.parent_id) && hops < 20; hops++) s = sessions.get(s.parent_id);
      return s;
    };

    // Messages with anything new in them. A session seen for the first time is read from its start,
    // so its totals are whole.
    const changed = new Map<string, string>(); // message -> session
    let newest = this.cursor;
    for (const table of ["message", "part"] as const) {
      for (const r of all(`select ${table === "message" ? "id" : "message_id as id"}, session_id, time_updated from ${table} where time_updated >= ?`, this.cursor)) {
        changed.set(r.id, r.session_id);
        newest = Math.max(newest, r.time_updated);
      }
    }
    for (const id of new Set(changed.values())) {
      if (this.loaded.has(id)) continue;
      this.loaded.add(id);
      for (const r of all("select id from message where session_id = ?", id)) changed.set(r.id, id);
    }

    const events: AgentEvent[] = [];
    const messages = [...changed].flatMap(([id, sid]) => all("select id, time_created, data from message where id = ?", id).map((m) => ({ ...m, sid }) as Row));
    messages.sort((a, b) => a.time_created - b.time_created || (a.id < b.id ? -1 : 1));
    for (const m of messages) {
      const root = rootOf(m.sid);
      if (!root) continue;
      if (this.announced.get(root.id) !== root.title) {
        this.announced.set(root.id, root.title);
        events.push({ kind: "session", sessionId: root.id, agent: "opencode", ts: new Date(root.time_created).toISOString(), cwd: root.directory, title: root.title });
      }
      const parts = all("select id, time_created, data from part where message_id = ? order by id", m.id).map((p) => ({ id: p.id, created: p.time_created, data: JSON.parse(p.data) }));
      events.push(...parseOpenCode({ id: m.id, sessionId: root.id, subagent: root.id !== m.sid, data: JSON.parse(m.data), parts }, this.state));
    }
    this.cursor = newest;
    return events;
  }

  close(): void {
    this.db?.close();
    this.db = null;
  }
}
