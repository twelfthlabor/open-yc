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
  if (!r.ok) throw new Error(data?.error?.message ?? data?.error ?? data?.message ?? `HTTP ${r.status}`);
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

const ICONS = {
  close: "M4 4l8 8M12 4l-8 8",
  back: "M13 8H3M7 4L3 8l4 4",
  lock: "M4 7.5h8v6H4zM5.5 7.5V5a2.5 2.5 0 0 1 5 0v2.5",
  issue: "M8 2a6 6 0 1 0 0 12A6 6 0 0 0 8 2zM8 7.5v1",
  pull: "M4 6v4M4 6a2 2 0 1 0 0-4 2 2 0 0 0 0 4zM4 14a2 2 0 1 0 0-4 2 2 0 0 0 0 4zM12 10V6a2 2 0 0 0-2-2H8M10 2L8 4l2 2M12 14a2 2 0 1 0 0-4 2 2 0 0 0 0 4z",
};
const Icon = ({ name, label }: { name: keyof typeof ICONS; label?: string }) => (
  <svg className="v-icon" viewBox="0 0 16 16" role={label ? "img" : undefined} aria-label={label} aria-hidden={label ? undefined : true}>
    <path d={ICONS[name]} />
  </svg>
);

/** What a GET through the vendor's API returns now, asked again whenever the simulator changes. */
function useRead<T = Json>(sim: string, path: string, headers: Record<string, string>, tick: number, query?: Record<string, string>) {
  const [data, setData] = useState<{ key: string; body: T }>();
  const key = `${path}?${new URLSearchParams(query)}`;
  useEffect(() => {
    let current = true;
    api(`/sims/${sim}/act`, "POST", { method: "GET", path, headers, query }).then((body) => current && setData({ key, body }), () => {});
    return () => {
      current = false;
    };
  }, [sim, key, tick]);
  return data?.key === key ? data.body : undefined;
}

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
      <div className="sl-avatar" style={{ background: `hsl(${hue(m.user ?? name)} 45% 32%)` }} aria-hidden>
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
  if (!people.length) return <p className="sl-empty">No person is a member here, so only the app can post.</p>;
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
  const isDm = (c: Json) => c.is_im || c.is_mpim;
  const named = list.filter((c) => !isDm(c)).sort((a, b) => a.name.localeCompare(b.name));
  const dms = list.filter(isDm);
  const current = channels[open ?? ""] ?? named.find((c) => c.is_general) ?? named[0];
  const messages = rows(state.messages).filter((m) => m.channel === current?.id).sort((a, b) => Number(a.ts) - Number(b.ts));
  const top = messages.filter((m) => !m.thread_ts || m.thread_ts === m.ts);
  const parent = messages.find((m) => m.ts === thread);
  const replies = messages.filter((m) => m.thread_ts === thread && m.ts !== thread);
  // Only members can post, as in Slack.
  const people = rows(users).filter((u) => !u.is_bot && !u.deleted && current?.members.includes(u.id));
  const team = rows(state.team)[0];
  // Named after the people in it, since the view belongs to no one member.
  const dmName = (c: Json) => {
    const humans = c.members.filter((id: string) => !users[id]?.is_bot);
    return (humans.length ? humans : c.members).map((id: string) => users[id]?.real_name || users[id]?.name || id).join(", ");
  };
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
            {c.is_private ? <Icon name="lock" label="Private channel" /> : <span aria-hidden>#</span>} {c.name}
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
              <h2>{isDm(current) ? dmName(current) : `# ${current.name}`}</h2>
              {current.topic?.value && <p>{current.topic.value}</p>}
            </header>
            <div className="sl-history">
              {top.length ? top.map((m) => <SlackMessage key={m.id} m={m} users={users} channels={channels} onThread={() => setThread(m.ts)} />) : <p className="sl-empty">No messages yet. Start the conversation.</p>}
            </div>
            <SlackComposer key={current.id} sim={sim} channel={current.id} people={people} placeholder={`Message ${isDm(current) ? dmName(current) : `#${current.name}`}`} onError={onError} />
          </>
        )}
      </section>
      {parent && current && (
        <aside className="sl-thread" aria-label="Thread">
          <header className="sl-header">
            <h2>Thread</h2>
            <button className="sl-close" onClick={() => setThread(undefined)} aria-label="Close thread">
              <Icon name="close" />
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

const STRIPE_PAGES = ["Home", "Payments", "Checkout", "Customers", "Subscriptions", "Invoices"] as const;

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
              <h2>Today</h2>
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
              <h3>Recent payments</h3>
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
          {page === "Checkout" && !rows(state.checkout_sessions).length && <p>No Checkout Sessions yet. Create one through the API and its payment page opens from here.</p>}
          {page === "Checkout" && !!rows(state.checkout_sessions).length && (
            <div className="st-scroll">
              <table className="st-table">
                <thead>
                  <tr>
                    <th>Amount</th>
                    <th>Status</th>
                    <th>Items</th>
                    <th>Customer</th>
                    <th>Payment page</th>
                  </tr>
                </thead>
                <tbody>
                  {rows(state.checkout_sessions)
                    .reverse()
                    .map((cs) => (
                      <tr key={cs.id}>
                        <td className="st-amount">{money(cs.amount_total, cs.currency)}</td>
                        <td>
                          <span className={`st-pill ${cs.status === "complete" ? "ok" : cs.status === "open" ? "warn" : "neutral"}`}>{cs.status}</span>
                        </td>
                        <td>{cs._line_items.map((i: Json) => `${i.quantity} × ${i.description}`).join(", ")}</td>
                        <td>{cs.customer_details?.email ?? cs.customer_email ?? who(cs.customer)}</td>
                        <td>
                          {cs.url ? (
                            <a href={cs.url} target="_blank" rel="noreferrer">
                              Open
                            </a>
                          ) : (
                            "Closed"
                          )}
                        </td>
                      </tr>
                    ))}
                </tbody>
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
          <h2>
            {money(pi.amount, pi.currency)} <span className={`st-pill ${tone}`}>{label}</span>
          </h2>
        </div>
        <button className="st-close" onClick={onClose} aria-label="Close payment">
          <Icon name="close" />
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
      <h3>Timeline</h3>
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

/** Dark or light text, whichever reads better on a label's color. */
function inkOn(hex: string) {
  const [r, g, b] = [0, 2, 4].map((i) => {
    const c = parseInt(hex.slice(i, i + 2), 16) / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b > 0.179 ? "#000" : "#fff";
}

const asUser = (login: string) => ({ authorization: `Bearer ghp_dashboard_as_${login}` });

function Patch({ text }: { text: string }) {
  return (
    <pre className="gh-patch" tabIndex={0}>
      {text.split("\n").map((l, i) => (
        <span key={i} className={l.startsWith("@@") ? "hunk" : l.startsWith("+") ? "add" : l.startsWith("-") ? "del" : undefined}>
          {l || " "}
        </span>
      ))}
    </pre>
  );
}

function GitHubCode({ sim, repo, branches, login, tick }: { sim: string; repo: Json; branches: string[]; login: string; tick: number }) {
  const [picked, setBranch] = useState<string>(repo.default_branch);
  const [file, setFile] = useState<string>();
  const branch = branches.includes(picked) ? picked : repo.default_branch;
  const tree = useRead(sim, `/repos/${repo.id}/git/trees/${branch}`, asUser(login), tick, { recursive: "1" });
  const files: string[] = (tree?.tree ?? []).filter((e: Json) => e.type === "blob").map((e: Json) => e.path);
  const shown = file && files.includes(file) ? file : (files.find((f) => /^readme/i.test(f)) ?? files[0]);
  const got = useRead(sim, `/repos/${repo.id}/contents/${shown ?? ""}`, asUser(login), tick, { ref: branch });
  const text = typeof got?.content === "string" ? new TextDecoder().decode(Uint8Array.from(atob(got.content.replace(/\s/g, "")), (c) => c.charCodeAt(0))) : undefined;
  return (
    <div className="gh-code">
      <div className="gh-files">
        <select aria-label="Branch" value={branch} onChange={(e) => setBranch(e.target.value)}>
          {branches.map((b) => (
            <option key={b}>{b}</option>
          ))}
        </select>
        {files.map((f) => (
          <button key={f} className={f === shown ? "on" : ""} aria-pressed={f === shown} onClick={() => setFile(f)}>
            {f}
          </button>
        ))}
      </div>
      <div className="gh-file">
        <h2>{shown ?? "No files on this branch"}</h2>
        {text !== undefined && <pre tabIndex={0}>{text.includes("\0") ? "Binary file" : text}</pre>}
      </div>
    </div>
  );
}

function GitHubFiles({ sim, item, login, tick }: { sim: string; item: Json; login: string; tick: number }) {
  const files = useRead<Json[]>(sim, `/repos/${item.repo}/pulls/${item.number}/files`, asUser(login), tick, { per_page: "100" });
  if (!Array.isArray(files)) return null;
  const sum = (k: string) => files.reduce((n, f) => n + f[k], 0);
  return (
    <section aria-label="Files changed">
      <h3>
        {files.length} {files.length === 1 ? "file" : "files"} changed{" "}
        <small>
          <span className="gh-plus">+{sum("additions")}</span> <span className="gh-minus">−{sum("deletions")}</span>
        </small>
      </h3>
      {files.map((f) => (
        <details key={f.filename} className="gh-diff" open>
          <summary>
            {f.filename} <small>{f.status}</small>
          </summary>
          {f.patch ? <Patch text={f.patch} /> : <p>Binary file, or no change to its text.</p>}
        </details>
      ))}
    </section>
  );
}

function GitHubRepo({ sim, tick, onError }: { sim: string; tick: number; onError: (m: string) => void }) {
  const state = useSimState(sim, tick);
  const [kind, setKind] = useState<"code" | "issues" | "pulls">("issues");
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
  const branches = rows(state.branches).filter((b) => b.repo === repo.id).map((b) => b.name);
  const switchKind = (k: "code" | "issues" | "pulls") => {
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
        <nav className="gh-tabs" aria-label="Repository">
          <button className={kind === "code" ? "on" : ""} onClick={() => switchKind("code")}>
            Code
          </button>
          <button className={kind === "issues" ? "on" : ""} onClick={() => switchKind("issues")}>
            Issues
          </button>
          <button className={kind === "pulls" ? "on" : ""} onClick={() => switchKind("pulls")}>
            Pull requests
          </button>
        </nav>
      </header>
      {kind === "code" ? (
        <GitHubCode key={repo.id} sim={sim} repo={repo} branches={branches} login={repo.owner} tick={tick} />
      ) : selected ? (
        <GitHubThread key={selected.id} sim={sim} tick={tick} state={state} item={selected} onBack={() => setOpen(undefined)} onError={onError} />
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
                <span className={`gh-icon ${i.merged_at ? "merged" : i.state}`}>
                  <Icon name={i.is_pr ? "pull" : "issue"} label={i.merged_at ? "Merged" : i.state === "open" ? "Open" : "Closed"} />
                </span>
                <span className="gh-title">
                  {i.title}
                  {i.labels.map((n: string) => {
                    const color = labels[`${repo.id}:${n}`]?.color ?? "ededed";
                    return (
                      <span key={n} className="gh-label" style={{ background: `#${color}`, color: inkOn(color) }}>
                        {n}
                      </span>
                    );
                  })}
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

function GitHubThread({ sim, tick, state, item, onBack, onError }: { sim: string; tick: number; state: Record<string, Record<string, Json>>; item: Json; onBack: () => void; onError: (m: string) => void }) {
  const comments = rows(state.comments).filter((c) => c.issue === item.id).sort((a, b) => (a.created_at < b.created_at ? -1 : 1));
  const people = rows(state.users).filter((u) => u.type === "User");
  const [as, setAs] = useState(people[0]?.login ?? "");
  const [text, setText] = useState("");
  const post = async () => {
    try {
      const r = await act(sim, { path: `/repos/${item.repo}/issues/${item.number}/comments`, headers: asUser(as), body: { body: text } });
      if (r?.message && !r.id) throw new Error(r.message);
      setText("");
    } catch (e) {
      onError((e as Error).message);
    }
  };
  const merge = () => act(sim, { method: "PUT", path: `/repos/${item.repo}/pulls/${item.number}/merge`, headers: asUser(as) }).catch((e: Error) => onError(`${as} could not merge this. GitHub's answer: ${e.message}`));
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
        <Icon name="back" /> All {item.is_pr ? "pull requests" : "issues"}
      </button>
      <h2>
        {item.title} <span className="gh-num">#{item.number}</span>
      </h2>
      <p>
        <span className={`gh-state ${item.merged_at ? "merged" : item.state}`}>{item.merged_at ? "Merged" : item.state === "open" ? "Open" : "Closed"}</span> {item.user} opened this {item.is_pr ? `to merge ${item.head} into ${item.base}` : "issue"}
      </p>
      {box("body", item.user, item.created_at, item.body)}
      {comments.map((c) => box(c.id, c.user, c.created_at, c.body))}
      {item.is_pr && <GitHubFiles sim={sim} item={item} login={as} tick={tick} />}
      <div className="gh-reply">
        <textarea aria-label="Leave a comment" placeholder="Leave a comment" rows={3} value={text} onChange={(e) => setText(e.target.value)} />
        <div>
          <label>
            Act as{" "}
            <select value={as} onChange={(e) => setAs(e.target.value)}>
              {people.map((p) => (
                <option key={p.login} value={p.login}>
                  {p.login}
                </option>
              ))}
            </select>
          </label>
          <span className="gh-actions">
            {item.is_pr && item.state === "open" && !item.draft && (
              <button className="gh-primary" onClick={merge}>
                Merge pull request
              </button>
            )}
            <button className="gh-primary" disabled={!text.trim()} onClick={post}>
              Comment
            </button>
          </span>
        </div>
      </div>
    </div>
  );
}
