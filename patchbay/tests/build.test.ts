import { describe, expect, it } from "vitest";
import { build } from "../src/core/build.ts";
import { readHar, siteOf } from "../src/core/har.ts";
import { readCsv } from "../src/core/csv.ts";
import { parsePage, readTables, readText } from "../src/core/html.ts";
import { fixture, buildFrom, har } from "./helpers.ts";

const BASE = "http://127.0.0.1:47611";
const make = (text: string, options: Partial<Parameters<typeof build>[1]> = {}) => build(readHar(text), { name: "t", ...options });

describe("reading a recording", () => {
  it("keeps pages and data, joins redirects, and drops styles and beacons", () => {
    const rec = readHar(fixture("stock", BASE));
    expect(rec.exchanges.map((e) => `${e.method} ${e.url.pathname}`)).toEqual(["GET /login", "POST /login", "GET /stock", "GET /api/session", "POST /api/stock/search"]);
  });
  it("leaves out other sites and says so", () => {
    const rec = readHar(har({ url: "https://app.shop.co.uk/a", text: "<p>a" }, { url: "https://api.shop.co.uk/b", json: { b: 1 } }, { url: "https://track.example.com/c", json: { c: 1 } }));
    expect(rec.exchanges).toHaveLength(2);
    expect(rec.skipped).toEqual({ "track.example.com": 1 });
  });
  it("knows which hosts belong together", () => {
    expect(["app.example.com", "example.com", "a.b.shop.co.uk", "127.0.0.1", "localhost"].map(siteOf)).toEqual(["example.com", "example.com", "shop.co.uk", "127.0.0.1", "localhost"]);
  });
  it("explains a file it cannot use", () => {
    expect(() => readHar("hello")).toThrow(/not a HAR file/);
    expect(() => readHar('{"log":{"entries":[]}}')).toThrow(/empty/);
    expect(() => readHar(har({ url: "https://a.com/", text: "" }))).toThrow(/no page contents/);
  });
});

describe("building a tool", () => {
  it("never writes a password, cookie or token from the recording into the file", () => {
    for (const [name, inputs] of [["orders", { query: "lamp" }], ["stock", { query: "lamp" }], ["note", { note: "Leave at the gate" }]] as const) {
      const text = fixture(name, BASE);
      const file = JSON.stringify(buildFrom(name, BASE, { name, inputs }).tool);
      expect(file).not.toContain("harbor-demo");
      expect(file).not.toContain('"buyer"');
      const made = [...new Set(text.match(/\b[a-f0-9]{32}\b/g))];
      expect(made.length).toBeGreaterThan(2);
      for (const value of made) expect(file).not.toContain(value);
    }
  });
  it("chooses the request that carries the inputs and only the steps it needs", () => {
    const { tool } = buildFrom("stock", BASE, { name: "find stock!", inputs: { query: "lamp" }, effect: "read" });
    expect(tool.name).toBe("find_stock");
    expect(tool.steps.map((s) => s.path)).toEqual(["/login", "/login", "/api/session", "/api/stock/search"]);
    expect(tool.steps[3].headers["x-request-token"]).toBe("{{s4.x-request-token}}");
  });
  it("marks anything that posts as a write until told otherwise", () => {
    expect(buildFrom("note", BASE, { name: "n", inputs: { note: "Leave at the gate" } }).tool.effect).toBe("write");
    expect(buildFrom("orders", BASE, { name: "o", inputs: { query: "lamp" } }).tool.effect).toBe("read");
  });
  it("points out an id that will always be the same", () => {
    expect(buildFrom("note", BASE, { name: "n", inputs: { note: "Leave at the gate" } }).notes.join()).toMatch(/Always uses 88145.*order=88145/);
  });
  it("says what the recording does send when an input is not found", () => {
    expect(() => buildFrom("orders", BASE, { name: "o", inputs: { query: "lantern" } })).toThrow(/never sends query=lantern.*q=lamp/);
  });
  it("keeps a bearer token's scheme and asks for the token", () => {
    const { tool } = make(har({ url: "https://a.com/x", headers: { authorization: "Bearer abcdef1234567890zz" }, json: { ok: true } }));
    expect(tool.steps[0].headers.authorization).toBe("Bearer {{secret.authorization}}");
    expect(tool.secrets[0].name).toBe("authorization");
  });
  it("reads a bearer token from the sign-in answer when it came from there", () => {
    const { tool } = make(har(
      { url: "https://a.com/login", body: { email: "me@a.com", password: "hunter2hunter2" }, json: { data: { jwt: "abcdef1234567890zz" } } },
      { url: "https://a.com/items", headers: { authorization: "Bearer abcdef1234567890zz" }, json: { items: [] } },
    ));
    expect(tool.steps[1].headers.authorization).toBe("Bearer {{s1.authorization}}");
    expect(tool.steps[0].body).toEqual({ json: { email: "{{secret.email}}", password: "{{secret.password}}" } });
  });
  it("copies a token cookie into its header, as sites with XSRF cookies expect", () => {
    const { tool } = make(har({ url: "https://a.com/", text: "<p>hi", sets: ["XSRF-TOKEN"] }, { url: "https://a.com/x", cookies: { "XSRF-TOKEN": "abc%3D123456789" }, headers: { "x-xsrf-token": "abc=123456789" }, body: { q: "lamp" }, json: { ok: true } }));
    expect(tool.steps.map((s) => s.path)).toEqual(["/", "/x"]);
    expect(tool.steps[1].headers["x-xsrf-token"]).toBe("{{cookie.XSRF-TOKEN}}");
  });
  it("finds a token inside a script", () => {
    const { tool } = make(har({ url: "https://a.com/", text: '<script>window.cfg = {"build":"77","token":"zx81abcdef123456"}</script>' }, { url: "https://a.com/x", headers: { "x-token": "zx81abcdef123456" }, json: { ok: true } }));
    expect(tool.steps[0].takes[0].from).toEqual({ before: '7","token":"', after: '"' });
  });
  it("finds a token the page wrote with escaped characters", () => {
    const { tool } = make(har({ url: "https://a.com/", text: '<form><input type="hidden" name="__Token" value="CfDJ8a&#x2B;b/9=="></form>' }, { url: "https://a.com/x", form: "__Token=CfDJ8a%2Bb%2F9%3D%3D&q=lamp", json: { ok: true } }));
    expect(tool.steps[0]?.takes).toEqual([{ name: "__Token", from: { field: "__Token" } }]);
  });
  it("warns when an id came from a list, since someone chose it", () => {
    const { notes } = make(har({ url: "https://a.com/list", json: [{ id: 5511 }, { id: 5522 }] }, { url: "https://a.com/item?itemId=5522", json: { name: "x" } }));
    expect(notes.join()).toMatch(/item 2 of the list/);
  });
  it("asks for a cookie when the recording starts signed in", () => {
    const { tool } = make(har({ url: "https://a.com/x", cookies: { session: "s3cr3tsessionvalue1" }, json: { ok: true } }));
    expect(tool.secrets).toEqual([{ name: "cookie", about: "A Cookie header from a browser signed in to a.com", optional: true }]);
    expect(JSON.stringify(tool)).not.toContain("s3cr3t");
  });
  it("knows a sign-in by its password field, even when that was left empty", () => {
    const { tool } = make(har({ url: "https://a.com/login", form: "username=hunter2hunter2&password=", text: "<p>in" }, { url: "https://a.com/x", json: { ok: true } }));
    expect(tool.secrets.map((s) => s.name)).toEqual(["username"]);
    expect(JSON.stringify(tool)).not.toContain("hunter2");
  });
  it("takes six digits for a two-factor code only right after the password", () => {
    const login = { url: "https://a.com/login", form: "user=me&password=hunter2hunter2", text: "<p>in" };
    const { tool } = make(har(login, { url: "https://a.com/check", body: { code: "123456" }, json: { ok: true } }, { url: "https://a.com/x", json: { ok: true } }));
    expect(tool.steps[1].body).toEqual({ json: { code: "{{secret.totp}}" } });
    expect(JSON.stringify(tool)).not.toContain("123456");
    // After other work, "code" is the site's own business.
    const lookup = make(har(login, { url: "https://a.com/save", body: { a: 1 }, json: { ok: true } }, { url: "https://a.com/item", body: { code: "123456" }, json: { ok: true } }));
    expect(lookup.tool.steps.at(-1)!.body).toEqual({ json: { code: "123456" } });
    expect(lookup.tool.secrets.map((s) => s.name)).toEqual(["user", "password"]);
  });
  it("refuses to save when a password also appears somewhere it would keep", () => {
    expect(() => make(har({ url: "https://a.com/login", form: "user=me&password=open", text: "<p>in" }, { url: "https://a.com/x?state=open", json: { ok: true } }))).toThrow(/password or cookie/);
  });
});

describe("reading comma-separated values", () => {
  it("handles quotes, line breaks inside them, other separators and short rows", () => {
    expect(readCsv('\uFEFFName,Note\r\n"Crane, A","said ""hi""\nleft"\r\nB\r\n\r\n')).toEqual({ labels: ["Name", "Note"], rows: [{ Name: "Crane, A", Note: 'said "hi"\nleft' }, { Name: "B", Note: "" }] });
    expect(readCsv("a;b;b\n1,5;2;3")).toEqual({ labels: ["a", "b", "b 2"], rows: [{ a: "1,5", b: "2", "b 2": "3" }] });
    expect(readCsv("a\tb\n1\t2").rows).toEqual([{ a: "1", b: "2" }]);
    expect(readCsv("")).toEqual({ labels: [], rows: [] });
  });
});

describe("reading a page", () => {
  it("keeps text wherever it is, one line per block", () => {
    const doc = parsePage('<nav>Menu</nav><div class="quote"><span>To be <b>or</b> not</span><div>by <i>W. S.</i></div></div><p>One<br>Two</p><script>var x</script><select><option>A</option></select><div>Tail</div>');
    expect(readText(doc)).toEqual(["To be or not", "by W. S.", "One", "Two", "Tail"]);
  });
  it("reads rows by column, names repeated columns, and skips layout tables", () => {
    const doc = parsePage("<h2>Fees</h2><table><tr><th>Item</th><th>Fee</th><th>Fee</th></tr><tr><td>A</td><td>1</td><td>2</td></tr></table><table><tr><td>layout</td><td>only</td></tr></table>");
    expect(readTables(doc)).toEqual([{ name: "Fees", labels: ["Item", "Fee", "Fee 2"], rows: [{ Item: "A", Fee: "1", "Fee 2": "2" }] }]);
  });
});
