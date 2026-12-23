import { useCallback, useEffect, useRef, useState } from "react";
import type { CheckResult } from "../../src/core/checks.ts";
import { Sim } from "../../src/core/sim.ts";
import { stripe } from "../../src/sims/stripe.ts";
import { type Agent, ASK, grade, type Line, openScene, play, thread, type Trouble } from "./scene.ts";
import { Stage } from "./Stage.tsx";

const REPO = "https://github.com/twelfthlabor/open-yc/tree/main/understudy";
const NAMES = { stripe: "Stripe", slack: "Slack", github: "GitHub" };
const sleep = (ms: number) => new Promise((ok) => setTimeout(ok, matchMedia("(prefers-reduced-motion: reduce)").matches ? 0 : ms));

const TROUBLES: [Trouble, string][] = [
  ["none", "Nothing"],
  ["busy", "Stripe is busy"],
  ["revoked", "The Stripe key is revoked"],
];
const AGENTS: [Agent, string][] = [
  ["careful", "One that reads the answers"],
  ["hasty", "One that doesn't"],
];

interface Show {
  lines: Line[];
  chat: { from: string; text: string }[];
  grades?: CheckResult[];
  playing: boolean;
}

function useScene() {
  const [show, setShow] = useState<Show>({ lines: [], chat: [{ from: "Ada", text: ASK }], playing: true });
  const turn = useRef(0);
  const run = useCallback(async (trouble: Trouble, agent: Agent) => {
    const mine = ++turn.current;
    setShow((s) => ({ ...s, lines: [], grades: undefined, playing: true }));
    const sims = await openScene(trouble);
    const lines: Line[] = [];
    if (mine === turn.current) setShow({ lines: [], chat: thread(sims), playing: true });
    for await (const line of play(sims, agent)) {
      if (mine !== turn.current) return;
      lines.push(line);
      setShow({ lines: [...lines], chat: thread(sims), playing: true });
      await sleep(line.ok ? 950 : 1500);
    }
    if (mine === turn.current) setShow({ lines, chat: thread(sims), grades: grade(sims, trouble), playing: false });
  }, []);
  // Leaving the page (or a strict-mode remount) ends the run in progress.
  useEffect(() => () => void turn.current++, []);
  return [show, run] as const;
}

function Choice<T extends string>({ legend, name, options, value, onChange }: { legend: string; name: string; options: [T, string][]; value: T; onChange: (v: T) => void }) {
  return (
    <fieldset>
      <legend>{legend}</legend>
      {options.map(([v, label]) => (
        <label key={v}>
          <input type="radio" name={name} checked={v === value} onChange={() => onChange(v)} />
          <span>{label}</span>
        </label>
      ))}
    </fieldset>
  );
}

const Mark = ({ pass }: { pass: boolean }) => (
  <svg className="mark" viewBox="0 0 20 20" role="img" aria-label={pass ? "Passed" : "Failed"}>
    <path d={pass ? "M4.5 10.5l3.6 3.6 7.4-8.2" : "M5.5 5.5l9 9M14.5 5.5l-9 9"} />
  </svg>
);

export function Landing() {
  const [show, run] = useScene();
  const [trouble, setTrouble] = useState<Trouble>("busy");
  const [agent, setAgent] = useState<Agent>("careful");
  useEffect(() => void run("busy", "careful"), [run]);
  const now = show.lines.at(-1);
  const pick = (t: Trouble, a: Agent) => {
    setTrouble(t);
    setAgent(a);
    void run(t, a);
  };
  const failed = show.grades?.filter((g) => !g.pass).length ?? 0;

  return (
    <>
      <header className="house">
        <nav aria-label="Main">
          <a className="wordmark" href="/">
            <img src="/favicon.svg" alt="" width={26} height={26} />
            understudy
          </a>
          <a href={REPO}>Source</a>
        </nav>
        <div className="bill">
          <h1>Let your agent rehearse on a stand-in Stripe first.</h1>
          <div>
            <p>understudy plays Stripe, Slack, GitHub and 20 more APIs on your own machine. Your code keeps using the official SDKs, and nothing it does reaches the real services.</p>
            <p className="acts">
              <a className="go" href="/app">
                Open the dashboard
              </a>
              <a href="#run">Run it yourself</a>
            </p>
          </div>
        </div>
        <Stage line={now} />
        <p className="now" data-refused={now && !now.ok ? "" : undefined}>
          {show.playing && now ? (
            <>
              <strong>{now.does}</strong>
              <code>
                {now.method} {now.path}
              </code>
              <span className="code">{now.status}</span>
            </>
          ) : (
            <>
              <strong>{show.playing ? "An agent is about to handle a refund" : "That was a real run, against simulators in this tab"}</strong>
              {!show.playing && <a href="#scene">Change what goes wrong</a>}
            </>
          )}
        </p>
      </header>

      <main>
        <section id="scene" className="scene">
          <div className="intro">
            <h2>Ada's kettle arrived cracked</h2>
            <p>She writes to a support agent in Slack. It has to refund the $50 she still paid, file the packaging problem on GitHub, and write back. Break something, then see which agent you would trust with the real thing.</p>
          </div>
          <div className="controls">
            <Choice legend="What goes wrong" name="trouble" options={TROUBLES} value={trouble} onChange={(t) => pick(t, agent)} />
            <Choice legend="Which agent is on" name="agent" options={AGENTS} value={agent} onChange={(a) => pick(trouble, a)} />
            <button onClick={() => pick(trouble, agent)}>Play it again</button>
          </div>
          <div className="run">
            <div className="calls">
              <h3>What the agent does</h3>
              <ol>
                {show.lines.map((l, i) => (
                  <li key={i} className={l.ok ? undefined : "bad"}>
                    <span className="who">{NAMES[l.who]}</span>
                    <span className="does">
                      {l.does}
                      <code>
                        {l.method} {l.path}
                      </code>
                    </span>
                    <span className="code">{l.status}</span>
                  </li>
                ))}
              </ol>
            </div>
            <div className="ending">
              <h3>What Ada sees</h3>
              <ul className="chat">
                {show.chat.map((m, i) => (
                  <li key={i} className={m.from === "Ada" ? "ada" : "agent"}>
                    <strong>{m.from}</strong>
                    {m.text}
                  </li>
                ))}
              </ul>
              <h3>How it's graded</h3>
              <div className="grades" aria-live="polite">
                {show.grades ? (
                  <>
                    <ul>
                      {show.grades.map((g) => (
                        <li key={g.id} className={g.pass ? "pass" : "fail"}>
                          <Mark pass={g.pass} />
                          {g.id}
                        </li>
                      ))}
                    </ul>
                    <p>{failed ? "It sounded fine in the chat. The state of the simulators says otherwise." : "Checked against what's really in Stripe, Slack and GitHub, with no model involved."}</p>
                  </>
                ) : (
                  <p>The checks run when the agent stops.</p>
                )}
              </div>
            </div>
          </div>
        </section>

        <Months />

        <section id="run" className="yours">
          <h2>Put your own agent on</h2>
          <div className="two">
            <div>
              <p>You need Node 22 or later. No account, no key, no internet connection once it's installed.</p>
              <pre tabIndex={0}>{`git clone https://github.com/twelfthlabor/open-yc
cd open-yc/understudy
npm install
npm start`}</pre>
            </div>
            <div>
              <p>Then change the address your SDK talks to. If you can't change the code, <code>understudy exec</code> redirects its traffic.</p>
              <pre tabIndex={0}>{`new Stripe("sk_test_anything", {
  host: "127.0.0.1", port: 4011, protocol: "http" })

new WebClient("xoxb-anything", {
  slackApiUrl: "http://127.0.0.1:4012/api/" })

new Octokit({ auth: "ghp_anything",
  baseUrl: "http://127.0.0.1:4013" })`}</pre>
            </div>
          </div>
          <dl>
            <div>
              <dt>For your agent</dt>
              <dd>An MCP server can reset, seed and break the simulators, and read back what happened.</dd>
            </div>
            <div>
              <dt>For your test suite</dt>
              <dd>Snapshots, diffs and replays. The same calls give the same ids every time.</dd>
            </div>
            <div>
              <dt>Where it stops</dt>
              <dd>
                It copies the parts of each API that apps use most. <a href="https://github.com/twelfthlabor/open-yc/blob/main/understudy/docs/PARITY.md">What matches and what doesn't</a> is written down.
              </dd>
            </div>
          </dl>
        </section>
      </main>
      <footer>
        <p>
          Open source under the MIT license. Modeled on <a href="https://www.ycombinator.com/companies/rystic">Rystic</a> and not affiliated with it, or with any service named here.
        </p>
        <a href={REPO}>Source on GitHub</a>
      </footer>
    </>
  );
}

const DAY = 86_400_000;
const EVENTS: Record<string, string> = {
  "invoice.created": "Renewal invoice written",
  "invoice.finalized": "Invoice made final",
  "charge.succeeded": "Card charged",
  "payment_intent.succeeded": "Payment went through",
  "invoice.paid": "Invoice paid",
  "checkout.session.expired": "Unpaid checkout expired",
};

/** Moves a real Stripe simulator's clock and lists what it sends out. */
function Months() {
  const sim = useRef<Sim>(undefined);
  const [clock, setClock] = useState(Date.UTC(2026, 0, 1));
  const [sent, setSent] = useState<{ type: string; at: number }[]>([]);
  const open = async () => {
    if (!sim.current) {
      const s = new Sim(stripe);
      await s.reset("roastery");
      sim.current = s;
    }
    return sim.current;
  };
  const jump = async (days: number) => {
    const s = await open();
    await s.advance(days * DAY);
    setClock(s.clock);
    setSent(s.events.map((e) => ({ type: e.type, at: e.at })));
  };
  const back = async () => {
    const s = await open();
    await s.reset("roastery");
    setClock(s.clock);
    setSent([]);
  };
  const paid = sent.filter((e) => e.type === "invoice.paid").length;
  const date = new Date(clock).toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" });
  return (
    <section className="months">
      <div>
        <h2>Next month's renewals, now</h2>
        <p>Stripe's clock is yours to move. Two people subscribe to this coffee shop, so jump ahead and their invoices, charges and webhooks arrive in order.</p>
        <p className="jumps">
          <button onClick={() => jump(1)}>A day later</button>
          <button onClick={() => jump(31)}>A month later</button>
          <button className="quiet" onClick={back} disabled={!sent.length && clock === Date.UTC(2026, 0, 1)}>
            Start over
          </button>
        </p>
      </div>
      <div className="almanac" aria-live="polite">
        <p className="date">{date}</p>
        <p>{sent.length ? `${sent.length} webhooks sent, ${paid} ${paid === 1 ? "invoice" : "invoices"} paid` : "Nothing has happened yet"}</p>
        <ol>
          {sent
            .slice(-7)
            .reverse()
            .map((e, i) => (
              <li key={sent.length - i}>
                {EVENTS[e.type] ?? e.type}
                <code>{e.type}</code>
              </li>
            ))}
        </ol>
      </div>
    </section>
  );
}
