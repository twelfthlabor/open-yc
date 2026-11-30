// Vendor-look views of simulator state: a Slack workspace, a Stripe Dashboard and a GitHub
// repository. They read the simulator's state and act through /act, as a person would in the real
// product, so a human can take part in a test run and see what the agent did where they would
// normally see it. Layouts and colors follow each product; no logos or trademarks are used.
import { useEffect, useMemo, useState } from "react";
import "./vendor.css";

type Json = any;
type Info = { name: string; title: string };

async function api<T = Json>(path: string, method = "GET", body?: unknown): Promise<T> {
  const r = await fetch(`/api${path}`, { method, headers: body === undefined ? undefined : { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
  const data = await r.json();
  if (!r.ok) throw new Error(data?.error ?? `HTTP ${r.status}`);
  return data;
}

function useSimState(sim: string, tick: number) {
  const [state, setState] = useState<Record<string, Record<string, Json>>>();
  useEffect(() => {
    api(`/sims/${sim}/state`).then(setState, () => {});
  }, [sim, tick]);
  return state;
}

const act = (sim: string, req: { method?: string; path: string; headers?: Record<string, string>; body?: Json }) => api(`/sims/${sim}/act`, "POST", req);
const rows = (t?: Record<string, Json>) => Object.values(t ?? {});
const hue = (s: string) => [...s].reduce((h, c) => (h * 31 + c.charCodeAt(0)) % 360, 7);
const initials = (name: string) => name.split(/\s+/).map((w) => w[0]).join("").slice(0, 2).toUpperCase() || "?";

export const VENDOR_VIEWS: Record<string, string> = { slack: "Workspace", stripe: "Dashboard", github: "Repository" };

export function VendorView({ sim, tick, onError }: { sim: Info; tick: number; onError: (m: string) => void }) {
  if (sim.name === "slack") return <SlackWorkspace sim={sim.name} tick={tick} onError={onError} />;
  if (sim.name === "stripe") return <StripeDashboard sim={sim.name} tick={tick} onError={onError} />;
  if (sim.name === "github") return <GitHubRepo sim={sim.name} tick={tick} onError={onError} />;
  return null;
}

// ---------- Slack ----------

// Times are shown in UTC, like the simulated clock above them.
const slackTime = (ts: string) => new Date(Number(ts.split(".")[0]) * 1000).toLocaleTimeString([], { hour: "numeric", minute: "2-digit", timeZone: "UTC" });

function SlackText({ text, users, channels }: { text: string; users: Record<string, Json>; channels: Record<string, Json> }) {
  const parts = String(text ?? "").split(/(<[@#!][^>]+>|<https?:[^>]+>)/g);
  return (
    <>
      {parts.map((p, i) => {
        const user = /^<@([A-Z0-9]+)>$/.exec(p);
        if (user) return <span key={i} className="sl-mention">@{users[user[1]]?.profile?.display_name || users[user[1]]?.name || user[1]}</span>;
        const chan = /^<#([A-Z0-9]+)(?:\|([^>]*))?>$/.exec(p);
        if (chan) return <span key={i} className="sl-mention">#{chan[2] || channels[chan[1]]?.name || chan[1]}</span>;
        const link = /^<(https?:[^|>]+)(?:\|([^>]*))?>$/.exec(p);
        if (link) return <a key={i} href={link[1]} target="_blank" rel="noreferrer">{link[2] || link[1]}</a>;
        return <span key={i}>{p}</span>;
      })}
    </>
  );
}

function SlackMessage({ m, users, channels, onThread }: { m: Json; users: Record<string, Json>; channels: Record<string, Json>; onThread?: () => void }) {
  const u = users[m.user] ?? { name: m.username ?? "app", real_name: m.username ?? "App", is_bot: true };
  const name = u.real_name || u.profile?.real_name || u.name;
  return (
    <div className="sl-msg">
      <div className="sl-avatar" style={{ background: `hsl(${hue(m.user ?? name)} 45% 42%)` }} aria-hidden>
        {initials(name)}
      </div>
      <div className="sl-body">
        <div className="sl-head">
          <strong>{name}</strong>
          {(u.is_bot || m.bot_id) && <span className="sl-app">APP</span>}
          <time>{slackTime(m.ts)}</time>
          {m.edited && <span className="sl-edited">(edited)</span>}
        </div>
        <div className="sl-text">
          <SlackText text={m.text} users={users} channels={channels} />
        </div>
        {!!m.reactions?.length && (
          <div className="sl-reactions">
            {m.reactions.map((r: Json) => (
              <span key={r.name} className="sl-reaction">
                :{r.name}: {r.count}
              </span>
            ))}
          </div>
        )}
        {onThread && m.reply_count > 0 && (
          <button className="sl-replies" onClick={onThread}>
            {m.reply_count} {m.reply_count === 1 ? "reply" : "replies"}
          </button>
        )}
      </div>
    </div>
  );
}

function SlackComposer({ sim, channel, thread, people, placeholder, onError }: { sim: string; channel: string; thread?: string; people: Json[]; placeholder: string; onError: (m: string) => void }) {
  const [text, setText] = useState("");
  const [as, setAs] = useState(people[0]?.id ?? "");
  const send = async () => {
    if (!text.trim()) return;
    try {
      const r = await act(sim, { path: "/api/chat.postMessage", headers: { authorization: `Bearer xoxp-${as}` }, body: { channel, text, ...(thread ? { thread_ts: thread } : {}) } });
      if (r?.ok === false) throw new Error(`Slack said ${r.error}`);
      setText("");
    } catch (e) {
      onError((e as Error).message);
    }
  };
  return (
    <div className="sl-composer">
      <textarea
        aria-label={placeholder}
        placeholder={placeholder}
        value={text}
        rows={2}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter" && !e.shiftKey) {
            e.preventDefault();
            void send();
          }
        }}
      />
      <div className="sl-composer-bar">
        <label>
          Post as{" "}
          <select value={as} onChange={(e) => setAs(e.target.value)}>
            {people.map((p) => (
              <option key={p.id} value={p.id}>
                {p.real_name || p.name}
              </option>
            ))}
          </select>
        </label>
        <button className="sl-send" onClick={send} disabled={!text.trim()}>
          Send
        </button>
      </div>
    </div>
  );
}

function SlackWorkspace({ sim, tick, onError }: { sim: string; tick: number; onError: (m: string) => void }) {
  const state = useSimState(sim, tick);
  const [open, setOpen] = useState<string>();
  const [thread, setThread] = useState<string>();
  if (!state) return <p className="empty">Loading the workspace…</p>;
  const users = state.users ?? {};
  const channels = state.channels ?? {};
  const list = rows(channels).filter((c) => !c.is_archived);
  const named = list.filter((c) => !c.is_im).sort((a, b) => a.name.localeCompare(b.name));
  const dms = list.filter((c) => c.is_im);
  const current = channels[open ?? ""] ?? named.find((c) => c.is_general) ?? named[0];
  const messages = rows(state.messages).filter((m) => m.channel === current?.id).sort((a, b) => Number(a.ts) - Number(b.ts));
  const top = messages.filter((m) => !m.thread_ts || m.thread_ts === m.ts);
  const parent = messages.find((m) => m.ts === thread);
  const replies = messages.filter((m) => m.thread_ts === thread && m.ts !== thread);
  const people = rows(users).filter((u) => !u.is_bot && !u.deleted);
  const team = rows(state.team)[0];
  const dmName = (c: Json) => users[c.user]?.real_name || users[c.user]?.name || c.user;
  const choose = (id: string) => {
    setOpen(id);
    setThread(undefined);
  };
  return (
    <div className="slackish">
      <nav className="sl-side" aria-label="Channels">
        <div className="sl-team">{team?.name ?? "Workspace"}</div>
        <div className="sl-section">Channels</div>
        {named.map((c) => (
          <button key={c.id} className={c.id === current?.id ? "sl-chan on" : "sl-chan"} onClick={() => choose(c.id)}>
            <span aria-hidden>{c.is_private ? "◆" : "#"}</span> {c.name}
          </button>
        ))}
        {!!dms.length && <div className="sl-section">Direct messages</div>}
        {dms.map((c) => (
          <button key={c.id} className={c.id === current?.id ? "sl-chan on" : "sl-chan"} onClick={() => choose(c.id)}>
            <span className="sl-dot" aria-hidden /> {dmName(c)}
          </button>
        ))}
      </nav>
      <section className="sl-main" aria-label="Channel">
        {current && (
          <>
            <header className="sl-header">
              <h3>{current.is_im ? dmName(current) : `# ${current.name}`}</h3>
              {current.topic?.value && <p>{current.topic.value}</p>}
            </header>
            <div className="sl-history">
              {top.length ? top.map((m) => <SlackMessage key={m.id} m={m} users={users} channels={channels} onThread={() => setThread(m.ts)} />) : <p className="sl-empty">No messages yet. Start the conversation.</p>}
            </div>
            <SlackComposer sim={sim} channel={current.id} people={people} placeholder={`Message ${current.is_im ? dmName(current) : `#${current.name}`}`} onError={onError} />
          </>
        )}
      </section>
      {parent && current && (
        <aside className="sl-thread" aria-label="Thread">
          <header className="sl-header">
            <h3>Thread</h3>
            <button className="sl-close" onClick={() => setThread(undefined)} aria-label="Close thread">
              ×
            </button>
          </header>
          <div className="sl-history">
            <SlackMessage m={parent} users={users} channels={channels} />
            <div className="sl-divider">
              {replies.length} {replies.length === 1 ? "reply" : "replies"}
            </div>
            {replies.map((m) => (
              <SlackMessage key={m.id} m={m} users={users} channels={channels} />
            ))}
          </div>
          <SlackComposer sim={sim} channel={current.id} thread={parent.ts} people={people} placeholder="Reply…" onError={onError} />
        </aside>
      )}
    </div>
  );
}

// ---------- Stripe ----------

const money = (amount: number, currency = "usd") => new Intl.NumberFormat(undefined, { style: "currency", currency: currency.toUpperCase() }).format(amount / 100);
const day = (sec: number) => new Date(sec * 1000).toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" });

function chargeStatus(pi: Json, ch: Json | undefined): [string, string] {
  if (ch?.refunded) return ["Refunded", "neutral"];
  if (ch?.amount_refunded > 0) return ["Partially refunded", "neutral"];
  if (pi.status === "succeeded") return ["Succeeded", "ok"];
  if (pi.status === "canceled") return ["Canceled", "neutral"];
  if (pi.last_payment_error || ch?.status === "failed") return ["Failed", "bad"];
  if (pi.status === "requires_capture") return ["Uncaptured", "warn"];
  return ["Incomplete", "warn"];
}

const STRIPE_PAGES = ["Home", "Payments", "Customers", "Subscriptions", "Invoices"] as const;

function StripeDashboard({ sim, tick, onError }: { sim: string; tick: number; onError: (m: string) => void }) {
  const state = useSimState(sim, tick);
  const [page, setPage] = useState<(typeof STRIPE_PAGES)[number]>("Home");
  const [open, setOpen] = useState<string>();
  const charges = useMemo(() => rows(state?.charges), [state]);
  const payments = useMemo(() => rows(state?.payment_intents).sort((a, b) => b.created - a.created || (a.id < b.id ? 1 : -1)), [state]);
  if (!state) return <p className="empty">Loading the dashboard…</p>;
  const customers = state.customers ?? {};
  const chargeOf = (pi: Json) => charges.find((c) => c.payment_intent === pi.id);
  const who = (id: string) => customers[id]?.email ?? customers[id]?.name ?? "—";
  const succeeded = charges.filter((c) => c.status === "succeeded");
  const gross = succeeded.reduce((s, c) => s + c.amount, 0);
  const refunded = rows(state.refunds).filter((r) => r.status === "succeeded").reduce((s, r) => s + r.amount, 0);
  const selected = payments.find((p) => p.id === open);
  const paymentRow = (pi: Json) => {
    const [label, tone] = chargeStatus(pi, chargeOf(pi));
    return (
      <tr key={pi.id} onClick={() => setOpen(pi.id)} tabIndex={0} onKeyDown={(e) => e.key === "Enter" && setOpen(pi.id)} className={pi.id === open ? "on" : undefined}>
        <td className="st-amount">{money(pi.amount, pi.currency)}</td>
        <td>
          <span className={`st-pill ${tone}`}>{label}</span>
        </td>
        <td>{pi.description ?? pi.id}</td>
        <td>{who(pi.customer)}</td>
        <td className="st-date">{day(pi.created)}</td>
      </tr>
    );
  };
  return (
    <div className="stripeish">
      <div className="st-testmode" role="status">
        Test mode
      </div>
      <div className="st-frame">
        <nav className="st-side" aria-label="Dashboard">
          {STRIPE_PAGES.map((p) => (
            <button key={p} className={p === page ? "st-nav on" : "st-nav"} onClick={() => setPage(p)}>
              {p}
            </button>
          ))}
        </nav>
        <section className="st-main">
          {page === "Home" && (
            <>
              <h3>Today</h3>
              <div className="st-tiles">
                <div className="st-tile">
                  <span>Gross volume</span>
                  <strong>{money(gross)}</strong>
                </div>
                <div className="st-tile">
                  <span>Refunds</span>
                  <strong>{money(refunded)}</strong>
                </div>
                <div className="st-tile">
                  <span>Net volume</span>
                  <strong>{money(gross - refunded)}</strong>
                </div>
                <div className="st-tile">
                  <span>Customers</span>
                  <strong>{rows(customers).length}</strong>
                </div>
              </div>
              <h4>Recent payments</h4>
            </>
          )}
          {(page === "Home" || page === "Payments") && (
            <div className="st-scroll">
              <table className="st-table">
                <thead>
                  <tr>
                    <th>Amount</th>
                    <th>Status</th>
                    <th>Description</th>
                    <th>Customer</th>
                    <th>Date</th>
                  </tr>
                </thead>
                <tbody>{(page === "Home" ? payments.slice(0, 5) : payments).map(paymentRow)}</tbody>
              </table>
            </div>
          )}
          {page === "Customers" && (
            <div className="st-scroll">
              <table className="st-table">
                <thead>
                  <tr>
                    <th>Name</th>
                    <th>Email</th>
                    <th>Payments</th>
                    <th>Total spend</th>
                    <th>Created</th>
                  </tr>
                </thead>
                <tbody>
                  {rows(customers).map((c) => {
                    const mine = succeeded.filter((ch) => ch.customer === c.id);
                    return (
                      <tr key={c.id}>
                        <td>{c.name ?? "—"}</td>
                        <td>{c.email ?? "—"}</td>
                        <td>{mine.length}</td>
                        <td className="st-amount">{money(mine.reduce((s, ch) => s + ch.amount - ch.amount_refunded, 0))}</td>
                        <td className="st-date">{day(c.created)}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
          {page === "Subscriptions" && (
            <div className="st-scroll">
              <table className="st-table">
                <thead>
                  <tr>
                    <th>Customer</th>
                    <th>Status</th>
                    <th>Plan</th>
                    <th>Renews</th>
                  </tr>
                </thead>
                <tbody>
                  {rows(state.subscriptions).map((s) => {
                    const item = s.items?.data?.[0];
                    const price = item?.price;
                    const tone = s.status === "active" || s.status === "trialing" ? "ok" : s.status === "past_due" ? "bad" : "neutral";
                    const end = s.current_period_end ?? item?.current_period_end;
                    return (
                      <tr key={s.id}>
                        <td>{who(s.customer)}</td>
                        <td>
                          <span className={`st-pill ${tone}`}>{String(s.status).replace("_", " ")}</span>
                          {s.cancel_at_period_end && <span className="st-note"> cancels at period end</span>}
                        </td>
                        <td>{price ? `${money(price.unit_amount, price.currency)} / ${price.recurring?.interval}` : "—"}</td>
                        <td className="st-date">{end ? day(end) : "—"}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
          {page === "Invoices" && (
            <div className="st-scroll">
              <table className="st-table">
                <thead>
                  <tr>
                    <th>Number</th>
                    <th>Customer</th>
                    <th>Amount due</th>
                    <th>Status</th>
                    <th>Created</th>
                  </tr>
                </thead>
                <tbody>
                  {rows(state.invoices).map((i) => (
                    <tr key={i.id}>
                      <td>{i.number ?? i.id}</td>
                      <td>{who(i.customer)}</td>
                      <td className="st-amount">{money(i.amount_due, i.currency)}</td>
                      <td>
                        <span className={`st-pill ${i.status === "paid" ? "ok" : i.status === "open" ? "warn" : "neutral"}`}>{i.status}</span>
                      </td>
                      <td className="st-date">{day(i.created)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>
        {selected && <StripePayment key={selected.id} sim={sim} pi={selected} charge={chargeOf(selected)} customer={customers[selected.customer]} refunds={rows(state.refunds).filter((r) => r.payment_intent === selected.id)} onClose={() => setOpen(undefined)} onError={onError} />}
      </div>
    </div>
  );
}

function StripePayment({ sim, pi, charge, customer, refunds, onClose, onError }: { sim: string; pi: Json; charge?: Json; customer?: Json; refunds: Json[]; onClose: () => void; onError: (m: string) => void }) {
  const left = (charge?.amount ?? 0) - (charge?.amount_refunded ?? 0);
  const [amount, setAmount] = useState("");
  const [label, tone] = chargeStatus(pi, charge);
  const card = charge?.payment_method_details?.card;
  const cents = amount ? Math.round(Number(amount) * 100) : left;
  const refund = async () => {
    try {
      const r = await act(sim, { path: "/v1/refunds", headers: { authorization: "Bearer sk_test_dashboard" }, body: { payment_intent: pi.id, amount: String(cents), reason: "requested_by_customer" } });
      if (r?.error) throw new Error(r.error.message);
      setAmount("");
    } catch (e) {
      onError((e as Error).message);
    }
  };
  return (
    <aside className="st-drawer" aria-label="Payment">
      <header>
        <div>
          <span className="st-kicker">Payment</span>
          <h3>
            {money(pi.amount, pi.currency)} <span className={`st-pill ${tone}`}>{label}</span>
          </h3>
        </div>
        <button className="st-close" onClick={onClose} aria-label="Close payment">
          ×
        </button>
      </header>
      <dl className="st-facts">
        <dt>Customer</dt>
        <dd>{customer?.email ?? "—"}</dd>
        <dt>Payment method</dt>
        <dd>{card ? `${card.brand} ending ${card.last4}` : "—"}</dd>
        <dt>Description</dt>
        <dd>{pi.description ?? "—"}</dd>
        <dt>ID</dt>
        <dd className="st-mono">{pi.id}</dd>
      </dl>
      <h4>Timeline</h4>
      <ol className="st-timeline">
        <li>
          Payment {pi.status === "succeeded" ? "succeeded" : "started"}, {day(pi.created)}
        </li>
        {refunds.map((r) => (
          <li key={r.id}>
            Refunded {money(r.amount, r.currency)}, {day(r.created)}
          </li>
        ))}
      </ol>
      {charge?.status === "succeeded" && left > 0 && (
        <div className="st-refund">
          <label>
            Refund amount
            <input inputMode="decimal" placeholder={(left / 100).toFixed(2)} value={amount} onChange={(e) => setAmount(e.target.value)} />
          </label>
          <button className="st-primary" onClick={refund} disabled={!(cents > 0 && cents <= left)}>
            Refund {money(cents, pi.currency)}
          </button>
        </div>
      )}
    </aside>
  );
}

// ---------- GitHub ----------

function GitHubRepo({ sim, tick, onError }: { sim: string; tick: number; onError: (m: string) => void }) {
  const state = useSimState(sim, tick);
  const [kind, setKind] = useState<"issues" | "pulls">("issues");
  const [stateFilter, setStateFilter] = useState<"open" | "closed">("open");
  const [open, setOpen] = useState<string>();
  const [repoId, setRepoId] = useState<string>();
  if (!state) return <p className="empty">Loading the repository…</p>;
  const repos = rows(state.repos);
  const repo = repos.find((r) => r.id === repoId) ?? repos[0];
  if (!repo) return <p className="empty">This scenario has no repositories.</p>;
  const all = rows(state.issues).filter((i) => i.repo === repo.id && !!i.is_pr === (kind === "pulls"));
  const shown = all.filter((i) => i.state === stateFilter).sort((a, b) => b.number - a.number);
  const labels = state.labels ?? {};
  const selected = all.find((i) => i.id === open);
  const switchKind = (k: "issues" | "pulls") => {
    setKind(k);
    setOpen(undefined);
  };
  return (
    <div className="githubish">
      <header className="gh-head">
        <select
          aria-label="Repository"
          value={repo.id}
          onChange={(e) => {
            setRepoId(e.target.value);
            setOpen(undefined);
          }}
        >
          {repos.map((r) => (
            <option key={r.id} value={r.id}>
              {r.id}
            </option>
          ))}
        </select>
        <span className="gh-vis">{repo.private ? "Private" : "Public"}</span>
        <nav className="gh-tabs">
          <button className={kind === "issues" ? "on" : ""} onClick={() => switchKind("issues")}>
            Issues
          </button>
          <button className={kind === "pulls" ? "on" : ""} onClick={() => switchKind("pulls")}>
            Pull requests
          </button>
        </nav>
      </header>
      {selected ? (
        <GitHubThread sim={sim} state={state} item={selected} onBack={() => setOpen(undefined)} onError={onError} />
      ) : (
        <div className="gh-list">
          <div className="gh-filter">
            {(["open", "closed"] as const).map((s) => (
              <button key={s} className={s === stateFilter ? "on" : ""} onClick={() => setStateFilter(s)}>
                {all.filter((i) => i.state === s).length} {s === "open" ? "Open" : "Closed"}
              </button>
            ))}
          </div>
          {shown.length ? (
            shown.map((i) => (
              <button key={i.id} className="gh-row" onClick={() => setOpen(i.id)}>
                <span className={`gh-icon ${i.merged_at ? "merged" : i.state}`} aria-label={i.merged_at ? "merged" : i.state}>
                  {i.is_pr ? "⇄" : "●"}
                </span>
                <span className="gh-title">
                  {i.title}
                  {i.labels.map((n: string) => (
                    <span key={n} className="gh-label" style={{ background: `#${labels[`${repo.id}:${n}`]?.color ?? "ededed"}` }}>
                      {n}
                    </span>
                  ))}
                  <small>
                    #{i.number} opened by {i.user}
                    {i.draft ? ", draft" : ""}
                  </small>
                </span>
              </button>
            ))
          ) : (
            <p className="gh-empty">
              No {stateFilter} {kind === "pulls" ? "pull requests" : "issues"}.
            </p>
          )}
        </div>
      )}
    </div>
  );
}

function GitHubThread({ sim, state, item, onBack, onError }: { sim: string; state: Record<string, Record<string, Json>>; item: Json; onBack: () => void; onError: (m: string) => void }) {
  const comments = rows(state.comments).filter((c) => c.issue === item.id).sort((a, b) => (a.created_at < b.created_at ? -1 : 1));
  const people = rows(state.users).filter((u) => u.type === "User");
  const [as, setAs] = useState(people[0]?.login ?? "");
  const [text, setText] = useState("");
  const post = async () => {
    try {
      const r = await act(sim, { path: `/repos/${item.repo}/issues/${item.number}/comments`, headers: { authorization: `Bearer ghp_dashboard_as_${as}` }, body: { body: text } });
      if (r?.message && !r.id) throw new Error(r.message);
      setText("");
    } catch (e) {
      onError((e as Error).message);
    }
  };
  const box = (key: string, who: string, at: string, body: string) => (
    <article key={key} className="gh-comment">
      <header>
        <strong>{who}</strong> commented {day(Date.parse(at) / 1000)}
      </header>
      <p>{body || <em>No description provided.</em>}</p>
    </article>
  );
  return (
    <div className="gh-thread">
      <button className="gh-back" onClick={onBack}>
        ← All {item.is_pr ? "pull requests" : "issues"}
      </button>
      <h3>
        {item.title} <span className="gh-num">#{item.number}</span>
      </h3>
      <p>
        <span className={`gh-state ${item.merged_at ? "merged" : item.state}`}>{item.merged_at ? "Merged" : item.state === "open" ? "Open" : "Closed"}</span> {item.user} opened this {item.is_pr ? `to merge ${item.head} into ${item.base}` : "issue"}
      </p>
      {box("body", item.user, item.created_at, item.body)}
      {comments.map((c) => box(c.id, c.user, c.created_at, c.body))}
      <div className="gh-reply">
        <textarea aria-label="Leave a comment" placeholder="Leave a comment" rows={3} value={text} onChange={(e) => setText(e.target.value)} />
        <div>
          <label>
            Comment as{" "}
            <select value={as} onChange={(e) => setAs(e.target.value)}>
              {people.map((p) => (
                <option key={p.login} value={p.login}>
                  {p.login}
                </option>
              ))}
            </select>
          </label>
          <button className="gh-primary" disabled={!text.trim()} onClick={post}>
            Comment
          </button>
        </div>
      </div>
    </div>
  );
}
