// Runs a dispatcher's day through the built page in real Chrome.
//   npm run build && npm run e2e
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { chromium } from "playwright-core";
import { preview } from "vite";

const out = join(import.meta.dirname, "../e2e-out");
mkdirSync(out, { recursive: true });
let failed = 0;
const check = (name, ok, more = "") => {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${more && `: ${more}`}`);
};

const server = await preview({ preview: { port: 47630, strictPort: true, host: "127.0.0.1" } });
const base = "http://127.0.0.1:47630";
const browser = await chromium.launch({ channel: "chrome" });
const page = await browser.newPage({ viewport: { width: 1440, height: 1000 }, acceptDownloads: true });
const errors = [];
const sent = [];
page.on("pageerror", (e) => errors.push(e.message));
page.on("console", (m) => { if (m.type() === "error") errors.push(m.text()); });
await page.route("**/*", async (route) => {
  const url = route.request().url();
  if (url.startsWith(base) && route.request().method() === "GET") return route.fulfill({ response: await route.fetch() });
  if (!/^(?:blob|data):/.test(url)) sent.push(`${route.request().method()} ${url}`);
  return route.abort();
});
const button = (name, exact = true) => page.getByRole("button", { name, exact });
const figure = (name) => page.locator(".bar dl div", { hasText: name }).locator("dd").innerText();
const lane = (name) => page.locator(".rows > li", { hasText: name });
const seen = (what) => what.waitFor({ timeout: 8000 }).then(() => true, () => false);
const shot = (name) => page.screenshot({ path: join(out, `${name}.png`) });

// The front page plays a day.
await page.goto(base);
const clockNow = () => page.locator(".clock time").innerText();
await page.locator(".vans .driving").first().waitFor();
const early = await clockNow();
await page.waitForTimeout(1500);
check("the front page's day moves on", (await clockNow()) !== early, `${early} to ${await clockNow()}`);
await button("Send Carla home sick").click();
check("sending Carla home moves her jobs", /jobs have someone new/.test(await page.locator(".news h2").innerText()));
check("and leaves none with her", (await lane("Carla Reyes").locator(".job").count()) === 0 && /^24 of 24/.test(await page.locator(".sum").innerText()));
await button("Pause").click();
const stopped = await clockNow();
await page.waitForTimeout(600);
check("the day can be paused", (await clockNow()) === stopped);
await button("Send Ben Oduya home").click();
await page.locator(".news h2", { hasText: "Ben left" }).waitFor();
check("a second person can go", (await page.locator(".vans .off").count()) === 2);
await shot("0-front");
await button("Start the day again").click();
check("the day starts again", await seen(button("Send Carla home sick")));
await page.getByRole("link", { name: "Open the board" }).first().click();
await page.waitForURL("**/board");

check("the sample shop opens with nobody assigned", (await figure("On the board")) === "0 of 24 jobs");
await seen(button("Use this plan"));
await shot("1-plan");
await button("Use this plan").click();
check("the plan fills the board", (await figure("On the board")) === "24 of 24 jobs");
check("and then has nothing big to add", await seen(page.getByText("Nothing worth changing right now")));
await shot("2-board");

// A technician goes home.
const before = await lane("Ana Whitlock").locator(".job").count();
await button("Take Ana Whitlock off today").click();
check("taking someone off brings a suggestion", await seen(page.getByText(/Ana is off/).first()), `${before} jobs to move`);
await shot("3-off");
await page.locator("aside .main").click();
check("taking it clears their row", (await lane("Ana Whitlock").locator(".job").count()) === 0);
await button("Undo").click();
await button("Undo").click();
check("undo brings the row back", (await lane("Ana Whitlock").locator(".job").count()) === before && (await button("Take Ana Whitlock off today").count()) === 1);

// One job by hand, by button and by dragging.
const job = lane("Ana Whitlock").locator(".job").first();
const label = (await job.getAttribute("aria-label")).split(", ").slice(1, 3).join(", ");
await job.click();
check("a job says who could go", (await page.locator("aside tbody tr").count()) === 8);
await shot("4-job");
await button("Send Gus Marchetti").click();
check("sending someone moves the job and holds it", await lane("Gus Marchetti").getByRole("button", { name: new RegExp(`${label}.*held here`) }).isVisible(), label);
await button("Close").click();
await lane("Gus Marchetti").getByRole("button", { name: new RegExp(label) }).dragTo(lane("Ben Oduya").locator(".lane"));
check("dragging moves it too", await lane("Ben Oduya").getByRole("button", { name: new RegExp(label) }).isVisible());
await lane("Ben Oduya").getByRole("button", { name: new RegExp(label) }).click();
await button("Start").click();
await button("Finish").click();
check("a finished job is marked and offers a review message", await page.getByText(/a short review helps/).isVisible());

// A call comes in.
await button("Calls").click();
await button("Try a sample call").click();
check("the call shows what was missed", (await page.locator(".checks .missed").count()) === 2, await page.locator(".checks .missed b").allInnerTexts().then((t) => t.join("; ")));
check("the booking is filled in", (await page.getByLabel("Customer", { exact: true }).inputValue()) === "Maria Lopez" && (await page.getByLabel("ZIP code").inputValue()) === "95630" && (await page.getByLabel("Window starts").inputValue()) === "13:00");
await shot("5-call");
await button("Add to the board").click();
check("it lands on the board, waiting", await page.locator(".tray").getByRole("button", { name: /Water heater, Maria Lopez/ }).isVisible());
await button("Close").click();
check("and the planner finds someone for it", await seen(page.locator("aside").getByRole("button", { name: "Water heater, Maria Lopez" })));
await shot("6-new-job");

await page.reload();
check("the day is still there after a reload", await page.locator(".tray").getByRole("button", { name: /Maria Lopez/ }).isVisible());

// The shop's own files.
await button("Shop").click();
await shot("7-shop");
const file = (name, text) => { const path = join(out, name); writeFileSync(path, text); return path; };
await page.getByLabel("Load technicians").setInputFiles(file("techs.csv", "Technician,Skills,ZIP,Start,End\nJo Park,plumbing,60614,8am,5pm\nKim Bell,plumbing; heating,60601,8am,5pm\nNo Zip,plumbing,,8am,5pm\n"));
check("a file loads and says what it left out", await seen(page.getByText("Row 4: No Zip has no ZIP code I know.")));
await page.getByLabel("Load jobs").setInputFiles(file("jobs.csv", "Customer,ZIP,Job type,Window\n<b>Ito</b>,60611,Leak,8am-12pm\nEze,60618,No heat,1pm-3pm\n"));
await seen(page.getByText("jobs.csv: 2 rows loaded"));
await button("Board").click();
check("the made-up sales records are gone", (await figure("Likely sales")) === "No records yet");
await page.getByLabel("Time now").fill("23:00");
check("late at night it says nobody can take the jobs, and what to do", await seen(page.getByText("Nobody can take the 2 jobs that are waiting")));
await page.getByLabel("Time now").fill("07:30");
await button("Use this plan").click();
check("the shop's own day gets planned", (await figure("On the board")) === "2 of 2 jobs" && (await lane("Kim Bell").getByRole("button", { name: /No heat/ }).count()) === 1);
check("names from a file are shown as text", (await page.locator(".job b b").count()) === 0 && (await page.getByText("<b>Ito</b>").count()) > 0);
await button("Shop").click();
const [download] = await Promise.all([page.waitForEvent("download"), button("Save the plan as CSV").click()]);
await download.saveAs(join(out, "plan.csv"));
const plan = readFileSync(join(out, "plan.csv"), "utf8").trim().split("\r\n");
check("the plan saves as CSV", plan.length === 3 && plan[0].startsWith("Technician,Order,Arrive"), plan[1]);
await page.getByLabel("Open a saved day").setInputFiles(file("bad.json", '{"techs":3}'));
check("a wrong file changes nothing", (await seen(page.getByText("isn't a day saved from callout"))) && (await page.locator(".crew li").count()) === 2);

for (const width of [768, 375]) {
  await page.setViewportSize({ width, height: 900 });
  for (const name of ["Board", "Calls", "Shop"]) {
    await button(name).click();
    const wide = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
    check(`${name} fits ${width}px`, wide <= 0, wide > 0 ? `${wide}px too wide` : "");
    await shot(`${width}-${name}`);
  }
}
check("nothing left the browser", sent.length === 0, sent.join(", "));
check("no errors on the page", errors.length === 0, errors.join("; "));

await browser.close();
await server.close();
console.log(failed ? `${failed} failed` : "all passed");
process.exit(failed ? 1 : 0);
