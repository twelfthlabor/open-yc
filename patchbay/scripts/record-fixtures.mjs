// Records the demo portal in real Chrome, the way a person would, and saves what dev tools would
// export. Usage: node scripts/record-fixtures.mjs
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { chromium } from "playwright-core";
import { PORTAL_PASSWORD, PORTAL_SETUP_KEY, PORTAL_USER, startPortal } from "../examples/portal.ts";
import { totp } from "../src/core/totp.ts";

// A fixed port, so that recording again changes only the tokens.
const { base, portal, close } = await startPortal({}, 47611);
const browser = await chromium.launch({ channel: "chrome", headless: true });
const out = join(import.meta.dirname, "../tests/fixtures");

async function record(name, act) {
  const context = await browser.newContext({ recordHar: { path: join(out, name), content: "embed", mode: "full" } });
  const page = await context.newPage();
  // Some ad blockers rewrite pages on their way to the browser. Fetching here keeps that, and any
  // request that is not the portal's, out of the fixtures.
  await page.route("**/*", async (route) => {
    if (!route.request().url().startsWith(base)) return route.abort();
    await route.fulfill({ response: await route.fetch({ maxRedirects: 0 }) });
  });
  await page.goto(`${base}/login`);
  await page.getByLabel("User").fill(PORTAL_USER);
  await page.getByLabel("Password").fill(PORTAL_PASSWORD);
  await page.getByRole("button", { name: "Sign in" }).click();
  if (portal.options.twoFactor) {
    await page.getByLabel("Code").fill(await totp(PORTAL_SETUP_KEY));
    await page.getByRole("button", { name: "Continue" }).click();
  }
  await page.waitForURL(/orders/);
  await act(page);
  await page.waitForLoadState("networkidle");
  await context.close();
  const har = JSON.parse(readFileSync(join(out, name), "utf8"));
  har.log.entries = har.log.entries.filter((e) => e.request.url.startsWith(base)).map(({ startedDateTime, time, request, response }) => ({ startedDateTime, time, request: { ...request, headers: request.headers.filter((h) => !/^(sec-|x-browser|x-sec)/i.test(h.name)) }, response, cache: {}, timings: { send: 0, wait: 0, receive: 0 } }));
  // Pages reached by a redirect skip the route above, so they are fetched again in the same session.
  for (const [i, e] of har.log.entries.entries()) {
    if (har.log.entries[i - 1]?.response.status !== 302) continue;
    const text = await (await fetch(e.request.url, { headers: { cookie: e.request.cookies.map((c) => `${c.name}=${c.value}`).join("; ") } })).text();
    e.response.content = { ...e.response.content, text, size: text.length };
  }
  writeFileSync(join(out, name), `${JSON.stringify(har, null, 1)}\n`);
  console.log(`recorded ${name}`);
}

await record("orders.har", async (page) => {
  await page.getByLabel("Search orders").fill("lamp");
  await page.getByLabel("Status").selectOption("Open");
  await page.getByRole("button", { name: "Search" }).click();
  await page.waitForURL(/q=lamp/);
});
await record("stock.har", async (page) => {
  await page.getByRole("link", { name: "Stock" }).click();
  await page.getByLabel("Find an item").fill("lamp");
  await page.getByRole("button", { name: "Find" }).click();
  await page.waitForSelector("#out li");
});
await record("note.har", async (page) => {
  await page.getByRole("link", { name: "88145" }).click();
  await page.getByLabel("Note").fill("Leave at the gate");
  await page.getByRole("button", { name: "Add note" }).click();
  await page.getByText("Leave at the gate").waitFor();
});
await record("export.har", async (page) => {
  await page.getByLabel("Search orders").fill("lamp");
  await page.getByRole("button", { name: "Search" }).click();
  await page.waitForURL(/q=lamp/);
  const download = page.waitForEvent("download");
  await page.getByRole("link", { name: "Export" }).click();
  await download;
});
portal.options.twoFactor = true;
await record("code.har", async (page) => {
  await page.getByLabel("Search orders").fill("lamp");
  await page.getByRole("button", { name: "Search" }).click();
  await page.waitForURL(/q=lamp/);
});
await browser.close();
await close();
