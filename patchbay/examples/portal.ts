// "Harbor Supply", a made-up supplier portal with no API: a login, one-time form tokens, HTML tables
// and a page that loads JSON. Tests record it in a real browser, and you can try patchbay on it:
//   node examples/portal.ts        then sign in with buyer / harbor-demo
import { randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type Server } from "node:http";
import { totp } from "../src/core/totp.ts";

export const PORTAL_USER = "buyer";
export const PORTAL_PASSWORD = "harbor-demo";
/** What an authenticator app would be set up with, when the portal asks for a code. */
export const PORTAL_SETUP_KEY = "JBSW Y3DP EHPK 3PXP";

interface Order {
  id: string;
  customer: string;
  item: string;
  total: string;
  status: "Open" | "Shipped";
  notes: string[];
}

const ITEMS = [
  { sku: "HS-1042", name: "Brass deck lamp", price: 84.5, stock: 12 },
  { sku: "HS-1077", name: "Oil lamp glass", price: 9.25, stock: 0 },
  { sku: "HS-2210", name: "Braided rope, 20 m", price: 31, stock: 140 },
  { sku: "HS-2215", name: "Rope cleat", price: 6.75, stock: 58 },
  { sku: "HS-3300", name: "Signal flag set", price: 120, stock: 3 },
];

const page = (title: string, body: string) => `<!doctype html><html><head><meta charset="utf-8"><title>${title} | Harbor Supply</title><link rel="stylesheet" href="/portal.css"></head><body><h1>${title}</h1>${body}</body></html>`;
const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);

export interface PortalOptions {
  /** Changes the site the way real sites change, to show what patchbay reports. */
  redesigned?: boolean;
  /** Asks for a code from an authenticator app after the password. */
  twoFactor?: boolean;
}

export function createPortal(options: PortalOptions = {}): Server & { options: PortalOptions; orders: Order[] } {
  const orders: Order[] = [
    { id: "88120", customer: "Gull Island Ferries", item: "Brass deck lamp", total: "$1,014.00", status: "Open", notes: [] },
    { id: "88131", customer: "North Pier Cafe", item: "Oil lamp glass", total: "$37.00", status: "Shipped", notes: [] },
    { id: "88145", customer: "Crane & Sons", item: "Rope cleat", total: "$270.00", status: "Open", notes: [] },
    { id: "88152", customer: "Gull Island Ferries", item: "Braided rope, 20 m", total: "$310.00", status: "Open", notes: [] },
  ];
  /** Session id to the form token it may use next, and whether it is signed in. */
  const sessions = new Map<string, { csrf: string; user: string | null }>();
  const token = () => randomBytes(16).toString("hex");

  const body = async (req: IncomingMessage) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    return Buffer.concat(chunks).toString("utf8");
  };

  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://portal");
    const sid = /(?:^|; )sid=([a-f0-9]+)/.exec(req.headers.cookie ?? "")?.[1];
    const session = sid ? sessions.get(sid) : undefined;
    const send = (status: number, type: string, text: string, headers: Record<string, string> = {}) => res.writeHead(status, { "content-type": `${type}; charset=utf-8`, ...headers }).end(text);
    const redirect = (to: string, headers: Record<string, string> = {}) => res.writeHead(302, { location: to, ...headers }).end();

    if (url.pathname === "/portal.css") return send(200, "text/css", "body{font:16px sans-serif;margin:2rem}td,th{padding:.3rem .8rem;text-align:left}");
    if (url.pathname === "/favicon.ico") return send(404, "text/plain", "");
    if (url.pathname === "/collect") return send(204, "text/plain", "");

    if (url.pathname === "/login" && req.method === "GET") {
      const id = token();
      const csrf = token();
      sessions.set(id, { csrf, user: null });
      return send(200, "text/html", page("Sign in", `<form method="post" action="/login"><input type="hidden" name="csrf" value="${csrf}"><label>User <input name="user"></label><label>Password <input name="password" type="password"></label><button>Sign in</button></form>`), { "set-cookie": `sid=${id}; Path=/; HttpOnly` });
    }
    if (url.pathname === "/login" && req.method === "POST") {
      const form = new URLSearchParams(await body(req));
      if (!session || form.get("csrf") !== session.csrf) return send(403, "text/html", page("Expired", "<p>This form has expired.</p>"));
      if (form.get("user") !== PORTAL_USER || form.get("password") !== PORTAL_PASSWORD) return send(200, "text/html", page("Sign in", "<p>Wrong user or password.</p>"));
      session.csrf = token();
      if (options.twoFactor) return redirect("/verify");
      session.user = PORTAL_USER;
      return redirect("/orders");
    }
    if (options.twoFactor && session && url.pathname === "/verify") {
      const form = new URLSearchParams(await body(req));
      if (req.method === "POST" && form.get("csrf") === session.csrf && form.get("code") === (await totp(PORTAL_SETUP_KEY))) {
        session.user = PORTAL_USER;
        return redirect("/orders");
      }
      return send(200, "text/html", page("Enter your code", `<form method="post" action="/verify"><input type="hidden" name="csrf" value="${session.csrf}"><label>Code <input name="code" inputmode="numeric" autocomplete="one-time-code"></label><button>Continue</button></form>`));
    }

    if (!session?.user) return url.pathname.startsWith("/api/") ? send(401, "application/json", '{"error":"signed out"}') : redirect("/login");

    if (url.pathname === "/" || url.pathname === "/orders") {
      const q = (url.searchParams.get("q") ?? "").toLowerCase();
      const status = url.searchParams.get("status") ?? "";
      const rows = orders.filter((o) => (!q || `${o.customer} ${o.item}`.toLowerCase().includes(q)) && (!status || o.status === status));
      const totalName = options.redesigned ? "Amount" : "Total";
      return send(200, "text/html", page("Orders", `
        <form action="/orders"><input name="q" value="${esc(url.searchParams.get("q") ?? "")}" aria-label="Search orders"><select name="status" aria-label="Status"><option value="">Any</option><option>Open</option><option>Shipped</option></select><button>Search</button></form>
        <p>${rows.length} orders</p>
        <table><caption>Orders</caption><thead><tr><th>Order</th><th>Customer</th><th>Item</th><th>${totalName}</th><th>Status</th></tr></thead><tbody>
        ${rows.map((o) => `<tr><td><a href="/orders/${o.id}">${o.id}</a></td><td>${esc(o.customer)}</td><td>${esc(o.item)}</td><td>${o.total}</td><td>${o.status}</td></tr>`).join("")}
        </tbody></table><p><a href="/orders.csv?${esc(url.searchParams.toString())}">Export</a> <a href="/stock">Stock</a></p>`));
    }
    if (url.pathname === "/orders.csv") {
      const q = (url.searchParams.get("q") ?? "").toLowerCase();
      const cell = (s: string) => (/[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s);
      const lines = [["Order", "Customer", options.redesigned ? "Product" : "Item", "Total"], ...orders.filter((o) => `${o.customer} ${o.item}`.toLowerCase().includes(q)).map((o) => [o.id, o.customer, o.item, o.total])];
      return send(200, "text/csv", `\uFEFF${lines.map((l) => l.map(cell).join(",")).join("\r\n")}\r\n`, { "content-disposition": 'attachment; filename="orders.csv"' });
    }

    const order = /^\/orders\/(\d+)(\/notes)?$/.exec(url.pathname);
    if (order) {
      const found = orders.find((o) => o.id === order[1]);
      if (!found) return send(404, "text/html", page("Not found", "<p>No such order.</p>"));
      if (order[2] && req.method === "POST") {
        const form = new URLSearchParams(await body(req));
        if (form.get("csrf") !== session.csrf) return send(403, "text/html", page("Expired", "<p>This form has expired.</p>"));
        session.csrf = token();
        found.notes.push(form.get("note") ?? "");
        return redirect(`/orders/${found.id}`);
      }
      return send(200, "text/html", page(`Order ${found.id}`, `
        <table><tr><th>Customer</th><td>${esc(found.customer)}</td></tr><tr><th>Item</th><td>${esc(found.item)}</td></tr><tr><th>Status</th><td>${found.status}</td></tr></table>
        <h2>Notes</h2><ul>${found.notes.map((n) => `<li>${esc(n)}</li>`).join("")}</ul>
        <form method="post" action="/orders/${found.id}/notes"><input type="hidden" name="csrf" value="${session.csrf}"><input name="note" aria-label="Note"><button>Add note</button></form>`));
    }

    if (url.pathname === "/stock") {
      return send(200, "text/html", page("Stock", `<form id="f"><input id="q" aria-label="Find an item"><label><input type="checkbox" id="in"> In stock only</label><button>Find</button></form><ul id="out"></ul>
        <script>
        fetch("/collect", { method: "POST", body: "page=stock" });
        const ready = fetch("/api/session").then((r) => r.json());
        document.getElementById("f").onsubmit = async (e) => {
          e.preventDefault();
          const { requestToken } = await ready;
          const r = await fetch("/api/stock/search", { method: "POST", headers: { "content-type": "application/json", "x-requested-with": "fetch", "x-request-token": requestToken }, body: JSON.stringify({ query: document.getElementById("q").value, filters: { inStock: document.getElementById("in").checked }, page: 1 }) });
          const { items } = await r.json();
          document.getElementById("out").innerHTML = items.map((i) => "<li>" + (i.name ?? i.title) + "</li>").join("") || "<li>Nothing found</li>";
        };
        </script>`));
    }
    if (url.pathname === "/api/session") return send(200, "application/json", JSON.stringify({ user: session.user, requestToken: session.csrf }));
    if (url.pathname === "/api/stock/search" && req.method === "POST") {
      if (req.headers["x-request-token"] !== session.csrf) return send(403, "application/json", '{"error":"bad request token"}');
      const { query = "", filters = {} } = JSON.parse(await body(req)) as { query?: string; filters?: { inStock?: boolean } };
      const items = ITEMS.filter((i) => i.name.toLowerCase().includes(query.toLowerCase()) && (!filters.inStock || i.stock > 0));
      return send(200, "application/json", JSON.stringify({ count: items.length, items: options.redesigned ? items.map(({ name, ...rest }) => ({ title: name, ...rest })) : items }));
    }
    return send(404, "text/html", page("Not found", "<p>No such page.</p>"));
  });
  return Object.assign(server, { options, orders });
}

export async function startPortal(options: PortalOptions = {}, port = 0): Promise<{ base: string; portal: ReturnType<typeof createPortal>; close: () => Promise<void> }> {
  const portal = createPortal(options);
  await new Promise<void>((resolve) => portal.listen(port, "127.0.0.1", resolve));
  const address = portal.address() as { port: number };
  return {
    base: `http://127.0.0.1:${address.port}`,
    portal,
    close: () => new Promise((resolve) => {
      portal.closeAllConnections();
      portal.close(() => resolve());
    }),
  };
}

if (import.meta.main) {
  const { base } = await startPortal({ redesigned: process.argv.includes("--redesigned"), twoFactor: process.argv.includes("--two-factor") }, 47610);
  console.log(`Harbor Supply is on ${base}. Sign in with ${PORTAL_USER} / ${PORTAL_PASSWORD}.`);
}
