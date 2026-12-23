// The page a Checkout Session's `url` opens: the order, a choice of test cards and a Pay button.
// Plain HTML without scripts, so a browser agent, a person or a form POST can all use it.
import type { Json } from "../core/sim.ts";

const ENTITIES: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
const esc = (s: unknown) => String(s ?? "").replace(/[&<>"']/g, (c) => ENTITIES[c]);

function money(amount: number, currency: string) {
  const f = new Intl.NumberFormat("en-US", { style: "currency", currency: currency.toUpperCase() });
  return f.format(amount / 10 ** f.resolvedOptions().maximumFractionDigits!);
}

const CSS = `
:root{--paper:#fff;--side:#f4f6fa;--ink:#1b2433;--muted:#5b6678;--line:#8a96a8;--go:#2f5bea;--go-ink:#fff;--bad:#b42318;color-scheme:light}
@media (prefers-color-scheme:dark){:root{--paper:#121826;--side:#0e1420;--ink:#e6eaf2;--muted:#97a3b8;--line:#66738a;--go:#7c9bff;--go-ink:#0e1420;--bad:#ff8a80;color-scheme:dark}}
*{box-sizing:border-box}
body{margin:0;min-height:100vh;display:grid;grid-template-columns:1fr 1fr;background:var(--paper);color:var(--ink);font:16px/1.5 system-ui,sans-serif}
section{height:100%;padding:clamp(24px,6vw,72px);display:flex;flex-direction:column;gap:20px}
section>*{width:100%;max-width:26rem}
.order{background:var(--side);align-items:flex-end}
h1{margin:0;font-size:2.4rem;line-height:1.1;letter-spacing:-.02em}
h1 small{font-size:1rem;letter-spacing:0;color:var(--muted);font-weight:400}
h2{margin:0;font-size:1.1rem}
p{margin:0}
.note{color:var(--muted);font-size:.9rem}
ul{list-style:none;margin:0;padding:0;display:grid;gap:12px}
li{display:grid;grid-template-columns:1fr auto;gap:0 16px}
li small{color:var(--muted)}
form{display:grid;gap:16px}
label.field{display:grid;gap:4px;font-size:.9rem}
input[type=email],input[type=text]{font:inherit;color:inherit;background:var(--paper);border:1px solid var(--line);border-radius:6px;padding:10px 12px}
fieldset{border:1px solid var(--line);border-radius:6px;padding:4px 0;margin:0}
legend{font-size:.9rem;padding:0 6px;margin-left:8px}
fieldset label{display:flex;gap:10px;align-items:baseline;padding:7px 14px}
button{font:inherit;font-weight:600;color:var(--go-ink);background:var(--go);border:0;border-radius:6px;padding:12px;cursor:pointer}
:focus-visible{outline:2px solid var(--go);outline-offset:2px}
.bad{color:var(--bad)}
a{color:inherit}
@media (max-width:760px){body{grid-template-columns:1fr;align-content:start}.order{align-items:stretch}section>*{max-width:none}}
`;

const page = (body: string) => `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Checkout</title><style>${CSS}</style></head>
<body>${body}</body></html>`;

export function checkoutPage(cs: Json, cards: { id: string; label: string }[], filled: { email?: string; name?: string; card?: string }, error?: string) {
  const items: Json[] = cs._line_items;
  const every = items.find((i) => i.price.recurring)?.price.recurring;
  const per = every ? ` <small>per ${every.interval_count > 1 ? `${every.interval_count} ${every.interval}s` : every.interval}</small>` : "";
  const total = money(cs.amount_total, cs.currency);
  const trial = cs._subscription_data.trial_period_days;
  const verb = cs.mode === "payment" ? `Pay ${total}` : trial ? "Start trial" : "Subscribe";
  return page(`<section class="order" aria-label="Order">
<p class="note">Test checkout served by understudy. No real payment is made.</p>
<h1>${esc(total)}${per}</h1>
${trial ? `<p>The first ${esc(trial)} days are free.</p>` : ""}
<ul>${items.map((i) => `<li><span>${esc(i.description)}</span><span>${esc(money(i.amount_total, i.currency))}</span><small>Quantity ${i.quantity}</small></li>`).join("")}</ul>
${cs.cancel_url ? `<p><a href="${esc(cs.cancel_url)}">Go back without paying</a></p>` : ""}
</section>
<main><section>
<h2>Payment details</h2>
${error ? `<p class="bad" role="alert">${esc(error)}</p>` : ""}
<form method="post">
<label class="field">Email<input type="email" name="email" required autocomplete="email" value="${esc(filled.email)}"></label>
<label class="field">Name on card<input type="text" name="name" required autocomplete="name" value="${esc(filled.name)}"></label>
<fieldset><legend>Test card</legend>
${cards.map((k, n) => `<label><input type="radio" name="card" value="${esc(k.id)}"${(filled.card ? filled.card === k.id : n === 0) ? " checked" : ""}><span>${esc(k.label)}</span></label>`).join("\n")}
</fieldset>
<button type="submit">${esc(verb)}</button>
</form>
</section></main>`);
}

export function closedPage(expired: boolean) {
  const [title, text] = expired ? ["This checkout has expired", "Go back to the shop and start again."] : ["This checkout is complete", "It was paid already. You won't be charged again."];
  return page(`<main><section><h1>${title}</h1><p>${text}</p></section></main>`);
}
