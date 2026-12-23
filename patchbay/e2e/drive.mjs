// Drives the built page in real Chrome, then runs the tool it downloads against the live portal.
//   npm run build && npm run e2e
import { execFile } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { chromium } from "playwright-core";
import { preview } from "vite";
import { PORTAL_SETUP_KEY, startPortal } from "../examples/portal.ts";

const out = join(import.meta.dirname, "../e2e-out");
mkdirSync(out, { recursive: true });
let failed = 0;
const check = (name, ok, more = "") => {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${more && `: ${more}`}`);
};

const site = await startPortal();
const server = await preview({ preview: { port: 47620, strictPort: true, host: "127.0.0.1" } });
const base = "http://127.0.0.1:47620";
const browser = await chromium.launch({ channel: "chrome" });
const page = await browser.newPage({ viewport: { width: 1280, height: 1000 }, acceptDownloads: true });
const errors = [];
const sent = [];
page.on("pageerror", (e) => errors.push(e.message));
// Fetching here keeps ad blockers that rewrite pages out of the test, and shows any request that leaves.
await page.route("**/*", async (route) => {
  const url = route.request().url();
  if (url.startsWith(base) && route.request().method() === "GET") return route.fulfill({ response: await route.fetch() });
  sent.push(`${route.request().method()} ${url}`);
  return route.abort();
});
await page.goto(base);

const cables = () => page.locator(".cables g").count();
await page.waitForFunction(() => document.querySelectorAll(".cables g").length === 5);
check("the sample is wired up", (await cables()) === 5, `${await cables()} cables`);
await page.waitForTimeout(800);
const replay = page.getByRole("button", { name: "Replay it" });
await replay.click();
check("the replay goes through the steps to the answer", await page.locator(".gives.came").waitFor({ timeout: 8000 }).then(() => true, () => false) && (await page.locator(".gives code").innerText()).includes("Brass deck lamp"));
await page.locator(".panel").scrollIntoViewIfNeeded();
await page.locator(".wiring").screenshot({ path: join(out, "panel.png") });

await page.getByLabel(/^inStock/).check();
check("ticking a value adds a cable", (await cables()) === 6);
await page.getByLabel("Call it").nth(1).fill("query");
check("two inputs cannot share a name", await page.getByText('Two values are both called "query"').isVisible());
check("nothing can be downloaded while it is wrong", await page.getByRole("button", { name: "Download the tool" }).isDisabled());
await page.getByLabel("Call it").nth(1).fill("in_stock");

const har = join(out, "note.har");
writeFileSync(har, readFileSync(join(import.meta.dirname, "../tests/fixtures/note.har"), "utf8").replaceAll("127.0.0.1:47611", new URL(site.base).host));
writeFileSync(join(out, "bad.har"), "hello");
const open = (path) => page.locator("input[type=file]").setInputFiles(path);
await open(join(out, "bad.har"));
check("a wrong file gets a clear message", await page.getByText("That is not a HAR file").waitFor({ timeout: 5000 }).then(() => true, () => false));
await open(har);
await page.getByRole("heading", { name: "note.har" }).waitFor();
check("a recording opens, and the message goes away", (await page.getByRole("alert").count()) === 0);
check("the note request was chosen", await page.getByLabel("POST /orders/88145/notes").isChecked());
await page.getByLabel(/^note:/).check();
await page.getByLabel(/^order:/).check();
await page.getByLabel("Name", { exact: true }).fill("add_note");
check("it is marked as changing something", (await page.getByLabel("On the site, it").inputValue()) === "write");
const [download] = await Promise.all([page.waitForEvent("download"), page.getByRole("button", { name: "Download the tool" }).click()]);
const tool = join(out, download.suggestedFilename());
await download.saveAs(tool);
check("the file has no password in it", !readFileSync(tool, "utf8").includes("harbor-demo"), download.suggestedFilename());
await promisify(execFile)(process.execPath, [join(import.meta.dirname, "../src/cli.ts"), "run", tool, "note=From the page", "order=88120", "--yes"], { env: { ...process.env, PATCHBAY_ADD_NOTE_USER: "buyer", PATCHBAY_ADD_NOTE_PASSWORD: "harbor-demo" } });
check("the downloaded tool works on the live site", site.portal.orders[0].notes.join() === "From the page");

// A sign-in with a two-factor code, and a downloaded file.
const run = async (name, args, env) => {
  const [file] = await Promise.all([page.waitForEvent("download"), page.getByRole("button", { name: "Download the tool" }).click()]);
  const saved = join(out, file.suggestedFilename());
  await file.saveAs(saved);
  const { stdout } = await promisify(execFile)(process.execPath, [join(import.meta.dirname, "../src/cli.ts"), "run", saved, ...args], { env: { ...process.env, [`PATCHBAY_${name}_USER`]: "buyer", [`PATCHBAY_${name}_PASSWORD`]: "harbor-demo", ...env } });
  return stdout;
};
for (const [file, name] of [["export", "EXPORT"], ["code", "CODED"]]) {
  const path = join(out, `${file}.har`);
  writeFileSync(path, readFileSync(join(import.meta.dirname, `../tests/fixtures/${file}.har`), "utf8").replaceAll("127.0.0.1:47611", new URL(site.base).host));
  await open(path);
  await page.getByRole("heading", { name: `${file}.har` }).waitFor();
  await page.getByLabel(/^q:/).check();
  await page.getByLabel("Name", { exact: true }).fill(name.toLowerCase());
  if (file === "export") {
    check("a file the browser did not record is explained", await page.getByText("Your browser saved it without").isVisible());
    check("the export tool returns new rows", (await run(name, ["q=rope"], {})).includes("Braided rope, 20 m"));
  } else {
    check("the setup key is asked for, with a warning about text messages", await page.getByText("If yours come by text message").isVisible());
    site.portal.options.twoFactor = true;
    check("the tool signs in with a code it made", (await run(name, ["q=rope"], { PATCHBAY_CODED_TOTP: PORTAL_SETUP_KEY })).includes("88152"));
  }
}

await page.setViewportSize({ width: 360, height: 780 });
await page.waitForTimeout(300);
await page.screenshot({ path: join(out, "phone.png"), fullPage: true });
const extra = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
check("no sideways scrolling on a phone", extra <= 0, `${extra}px`);
check("the recording was sent nowhere", sent.length === 0, sent.join(", "));
check("no page errors", errors.length === 0, errors.join("; "));

await browser.close();
await server.close();
await site.close();
console.log(failed ? `\n${failed} failed` : "\nall passed");
process.exit(failed ? 1 : 0);
