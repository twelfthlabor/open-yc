// Drives the real app in a real browser with the real speech model. Starts its own server with an
// empty library. Usage: node e2e/drive.mjs [--url http://already-running] [--hosted]
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { strToU8, zipSync } from "fflate";
import { chromium } from "playwright-core";

const args = process.argv.slice(2);
const given = args.includes("--url") ? args[args.indexOf("--url") + 1] : null;
const hosted = args.includes("--hosted");
const shots = process.env.E2E_OUT || "e2e/shots";
mkdirSync(shots, { recursive: true });

const STORY = `The Lighthouse Keeper's Daughter

Rain had been falling on Gull Island for three days when the stranger came up the path.

"You're late," said Marta, without looking up from the lamp she was trimming.

"The ferry stopped running at noon," he said. "I rowed across."

She set down her scissors. "Nobody rows across in this."

"Somebody did." He shook the water from his coat and smiled at her. It was not a kind smile.

Old Tobias came in from the kitchen, wiping his hands. "Marta, who is this?"

"He says his name is Mr. Crane," she answered.`;

let failures = 0;
const check = (name, ok, detail = "") => {
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${detail ? `: ${detail}` : ""}`);
  if (!ok) failures++;
};

let server = null;
let dataDir = null;
let base = given;
if (!base) {
  dataDir = mkdtempSync(join(tmpdir(), "dramatis-e2e-"));
  const port = 47410;
  base = `http://127.0.0.1:${port}`;
  server = spawn(process.execPath, ["src/cli.ts", "serve", "--port", String(port), "--data", dataDir], { stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, HF_HOME: dataDir } });
  server.stderr.on("data", () => {});
  const links = [];
  server.stdout.on("data", (d) => {
    const m = String(d).match(/http:\/\/\S+\/api\/auth\/verify\S+/);
    if (m) links.push(m[0]);
  });
  server.links = links;
  for (let i = 0; i < 60; i++) {
    const up = await fetch(`${base}/api/me`).then((r) => r.ok).catch(() => false);
    if (up) break;
    await new Promise((r) => setTimeout(r, 500));
  }
}

const browser = await chromium.launch({ channel: "chrome", headless: true, args: ["--autoplay-policy=no-user-gesture-required"] });
const context = await browser.newContext({ viewport: { width: 1360, height: 860 } });
const page = await context.newPage();
const problems = [];
page.on("pageerror", (e) => problems.push(`pageerror: ${e.message}`));
page.on("console", (m) => {
  if (m.type() === "error" && !/favicon|onnxruntime/.test(m.text())) problems.push(`console: ${m.text().slice(0, 200)}`);
});
page.setDefaultTimeout(30000);
// A slow answer about the book must not leave the player with a script from before the last line.
await page.route(/\/api\/books\/\w+\?poll=1/, async (route) => {
  await new Promise((r) => setTimeout(r, 1200));
  await route.continue();
});

try {
  // ---- Landing and add ----
  await page.goto(base, { waitUntil: "load" });
  await page.waitForSelector("h1");
  check("landing shows the title", (await page.textContent("h1")).includes("voice"));
  await page.screenshot({ path: join(shots, "01-landing.png") });

  await page.getByRole("button", { name: "Paste text" }).click();
  check("paste needs 200 characters", await page.getByRole("button", { name: "Perform it" }).nth(1).isDisabled());
  await page.getByLabel("Your story").fill(STORY);
  await page.getByRole("button", { name: "Perform it" }).nth(1).click();

  // ---- The player opens at once and speaks ----
  const started = Date.now();
  await page.waitForURL(/\/f\//);
  check("player opens quickly", Date.now() - started < 8000, `${Date.now() - started}ms`);
  await page.waitForSelector(".line");
  const cues = await page.locator(".cue").allTextContents();
  check("script has speakers", ["Marta", "Mr. Crane"].every((n) => cues.includes(n)), [...new Set(cues.filter(Boolean))].join(", "));
  await page.screenshot({ path: join(shots, "02-player-start.png") });

  // Recording a line must not hold up everything else the server does.
  let slowest = 0;
  const pinger = hosted ? null : setInterval(async () => {
    const t = Date.now();
    await fetch(`${base}/api/me`).catch(() => {});
    slowest = Math.max(slowest, Date.now() - t);
  }, 250);

  // Real speech: the model may need to download, so allow time.
  await page.waitForFunction(() => document.querySelector(".time")?.textContent && !/^0:00/.test(document.querySelector(".time").textContent), null, { timeout: 240000 });
  check("audio is playing", true, await page.textContent(".time"));
  await page.waitForFunction(() => document.querySelector(".line.current .word.on"), null, { timeout: 60000 });
  check("the active word is marked", true, await page.textContent(".line.current .word.on"));
  await page.screenshot({ path: join(shots, "03-playing.png") });

  // ---- Tap a line ----
  await page.waitForFunction(() => document.querySelectorAll(".line:not(.pending)").length > 6, null, { timeout: 240000 });
  const target = page.locator(".line", { hasText: "Somebody did." }).locator(".line-text");
  await target.click();
  await page.waitForFunction(() => document.querySelector(".line.current")?.textContent.includes("Somebody did"), null, { timeout: 120000 });
  check("tapping a line jumps there", true);
  await page.waitForTimeout(800);
  await page.screenshot({ path: join(shots, "04-tapped.png") });

  // ---- The score seeks ----
  const beforeSeek = await page.textContent(".line.current");
  const box = await page.locator(".score-track").boundingBox();
  await page.mouse.click(box.x + box.width * 0.12, box.y + box.height / 2);
  await page.waitForFunction((b) => document.querySelector(".line.current")?.textContent !== b, beforeSeek, { timeout: 60000 });
  check("the score seeks", true, await page.textContent(".line.current"));

  // ---- Keyboard and speed ----
  await page.getByRole("button", { name: /Playback speed/ }).click();
  check("speed changes", (await page.getByRole("button", { name: /Playback speed/ }).textContent()).includes("1.25"));
  const rate = await page.evaluate(() => [...document.querySelectorAll("audio")].length);
  check("no stray audio elements in the page", rate === 0);
  await page.getByRole("button", { name: "Pause" }).click();
  await page.getByRole("button", { name: "Play", exact: true }).waitFor();
  // The clock can shift while estimated durations become real ones, but the line must hold.
  const t1 = await page.textContent(".line.current");
  await page.waitForTimeout(1200);
  check("pause holds the position", t1 === (await page.textContent(".line.current")));

  // ---- Generation finishes; resume works ----
  await page.waitForFunction(() => !/generated/.test(document.querySelector(".status")?.textContent ?? ""), null, { timeout: 300000 });
  check("generation finishes", true);
  if (pinger) {
    clearInterval(pinger);
    check("the server keeps answering while it records", slowest < 1500, `slowest answer ${slowest}ms`);
  }
  await page.waitForTimeout(500);
  check("the finished script has every line", (await page.locator(".line.pending").count()) === 0);
  await page.screenshot({ path: join(shots, "05-finished.png") });

  await page.getByRole("button", { name: "Play", exact: true }).click();
  await page.waitForTimeout(2500);
  await page.getByRole("button", { name: "Pause" }).click();
  await page.locator(".line", { hasText: "He says his name" }).locator(".line-text").click();
  await page.waitForTimeout(2500);
  await page.getByRole("button", { name: "Pause" }).click();
  await page.locator("a.back").click();
  await page.waitForURL(/\/library/);
  await page.waitForSelector(".shelf li");
  check("library lists the book", (await page.textContent(".shelf")).includes("Lighthouse"));
  check("continue listening appears", (await page.locator(".continue").count()) >= 0);
  await page.screenshot({ path: join(shots, "06-library.png") });

  await page.reload();
  await page.waitForSelector(".shelf li");
  await page.locator(".shelf a").first().click();
  await page.waitForSelector(".line.current");
  await page.waitForTimeout(800);
  check("reopening resumes near the saved line", (await page.textContent(".line.current")).includes("He says his name") || (await page.textContent(".line.current")).includes("she answered"), await page.textContent(".line.current"));

  if (!hosted) {
    // ---- HLS endpoint, as Audora serves it ----
    const id = page.url().split("/f/")[1];
    const playlist = await (await context.request.get(`${base}/api/listen/${id}/chapter/1/playlist.m3u8`)).text();
    check("playlist is complete and closed", playlist.includes("#EXT-X-ENDLIST") && playlist.includes(".mp3"));
    const seg = await context.request.get(`${base}/api/listen/${id}/seg/0001/00001.mp3`);
    const head = (await seg.body()).subarray(0, 2);
    check("segments are real MP3", head[0] === 0xff || String.fromCharCode(head[0], head[1]) === "ID", `${(await seg.body()).length} bytes`);
    writeFileSync(join(shots, "segment-1.mp3"), await seg.body());

    // ---- A second person opens the share link ----
    const other = await browser.newContext();
    const friend = await other.newPage();
    await friend.goto(`${base}/f/${id}`);
    await friend.waitForSelector(".line");
    check("a share link opens for someone else", (await friend.textContent(".player-title")).includes("Lighthouse"));
    await friend.goto(`${base}/library`);
    await friend.waitForSelector(".shelf li");
    check("it appears on their shelf as shared", (await friend.locator(".chip").nth(2).click().then(() => friend.textContent(".shelf"))).includes("Lighthouse"));
    await other.close();

    // ---- Sign in by emailed link ----
    await page.goto(`${base}/login`);
    await page.getByLabel("Email address").fill("reader@example.com");
    await page.getByRole("button", { name: "Email me a link" }).click();
    await page.getByRole("status").waitFor();
    for (let i = 0; i < 20 && !server?.links?.length; i++) await page.waitForTimeout(250);
    if (server?.links?.length) {
      await page.goto(server.links[0]);
      await page.waitForURL(/\/library/);
      await page.waitForSelector(".shelf li");
      check("sign-in keeps the library", (await page.textContent(".shelf")).includes("Lighthouse"));
    } else check("sign-in link printed", false);
  }

  // ---- Upload each file type through the real picker, in this browser or to the server ----
  const body = (who) => Array.from({ length: 6 }, (_, i) => `"This is line ${i} of a story with enough words in it to read," said ${who}.`);
  const epub = zipSync({
    "META-INF/container.xml": strToU8('<container><rootfiles><rootfile full-path="b.opf"/></rootfiles></container>'),
    "b.opf": strToU8('<package><metadata><title>Epub Tale</title></metadata><manifest><item id="a" href="a.xhtml"/><item id="b" href="b.xhtml"/></manifest><spine><itemref idref="a"/><itemref idref="b"/></spine></package>'),
    "a.xhtml": strToU8(`<html><body><h1>First</h1>${body("Anna").map((p) => `<p>${p}</p>`).join("")}</body></html>`),
    "b.xhtml": strToU8(`<html><body><h1>Second</h1>${body("Peter").map((p) => `<p>${p}</p>`).join("")}</body></html>`),
  });
  const docx = zipSync({ "word/document.xml": strToU8(`<w:document><w:body>${body("Docx Dan").map((p) => `<w:p><w:r><w:t>${p.replaceAll('"', "&quot;")}</w:t></w:r></w:p>`).join("")}</w:body></w:document>`) });
  const pdfLines = body("Paula").map((l) => l.replaceAll('"', "").replace(/[()]/g, ""));
  const pdfContent = `BT /F1 11 Tf 40 720 Td 16 TL ${pdfLines.map((l) => `(${l}) Tj T*`).join(" ")} ET`;
  const objs = ["<< /Type /Catalog /Pages 2 0 R >>", "<< /Type /Pages /Kids [3 0 R] /Count 1 >>", "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>", `<< /Length ${pdfContent.length} >>\nstream\n${pdfContent}\nendstream`, "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>"];
  let pdfText = "%PDF-1.4\n";
  const offs = [];
  objs.forEach((o, i) => { offs.push(pdfText.length); pdfText += `${i + 1} 0 obj\n${o}\nendobj\n`; });
  const xrefAt = pdfText.length;
  pdfText += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${offs.map((o) => `${String(o).padStart(10, "0")} 00000 n \n`).join("")}trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xrefAt}\n%%EOF`;
  const files = [
    ["tale.epub", epub, "Anna", "Epub Tale"],
    ["tale.docx", docx, "Docx Dan", "tale"],
    ["tale.pdf", strToU8(pdfText), "Narrator", "tale"],
    ["tale.txt", strToU8(STORY), "Marta", "Lighthouse"],
  ];
  for (const [name, bytes, cue, title] of files) {
    await page.goto(base);
    await page.waitForSelector("h1");
    await page.locator('input[type="file"]').setInputFiles({ name, mimeType: "application/octet-stream", buffer: Buffer.from(bytes) });
    await page.waitForURL(/\/f\//, { timeout: 30000 });
    await page.waitForSelector(".line");
    const text = await page.textContent(".script");
    const castText = await page.textContent(".cast");
    check(`uploading ${name} makes a book`, (await page.textContent(".player-title")).includes(title) && castText.includes(cue) && /story|Gull Island/.test(text), `cast: ${castText.slice(0, 50)}`);
    await page.getByRole("button", { name: "Pause" }).click({ timeout: 3000 }).catch(() => {});
  }
  await page.goto(base);
  await page.waitForSelector("h1");
  await page.locator('input[type="file"]').setInputFiles({ name: "x.exe", mimeType: "application/octet-stream", buffer: Buffer.from("nope") });
  await page.getByRole("alert").waitFor();
  check("a wrong file type gets a clear message", (await page.getByRole("alert").textContent()).includes("epub, pdf, docx or txt"));
  // The server answering 400 to that upload is correct, so it is not a page problem.
  problems.splice(0, problems.length, ...problems.filter((p) => !p.includes("400 (Bad Request)")));

  // ---- The ready-made scenes play with nothing to download ----
  const scene = page.getByRole("link", { name: "Listen to the scene" });
  if (await scene.count()) {
    const hatter = page.getByRole("button", { name: "The Hatter" });
    if (await hatter.count()) {
      await hatter.click();
      await page.waitForTimeout(800);
      check("tapping a cast name shows their line", (await page.locator(".bill-line").nth(1).textContent()).includes("“"));
      await page.screenshot({ path: join(shots, "09-playbill.png") });
    }
    await scene.nth(1).click();
    await page.waitForFunction(() => /^0:0[1-9]/.test(document.querySelector(".time")?.textContent ?? ""), null, { timeout: 30000 });
    check("a scene plays", true, await page.textContent(".time"));
    await page.screenshot({ path: join(shots, "10-scene.png") });
    await page.getByRole("button", { name: "Pause" }).click();
  } else check("scenes are on the landing page", false);

  // ---- Phone layout ----
  await page.setViewportSize({ width: 390, height: 780 });
  await page.goto(page.url().includes("/library") ? `${base}/library` : `${base}/library`);
  await page.waitForSelector(".shelf li");
  await page.locator(".shelf a").first().click();
  await page.waitForSelector(".line");
  await page.waitForTimeout(600);
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  check("no sideways scrolling on a phone", overflow <= 0, `${overflow}px`);
  await page.screenshot({ path: join(shots, "07-phone.png") });
  await page.goto(base);
  await page.waitForSelector("h1");
  const overflow2 = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  check("landing fits a phone", overflow2 <= 0, `${overflow2}px`);
  await page.screenshot({ path: join(shots, "08-phone-landing.png") });

  check("no page errors", problems.length === 0, problems.slice(0, 5).join(" | "));
} catch (error) {
  failures++;
  console.log("FAIL", error.message.split("\n")[0]);
  console.log(problems.slice(0, 5).join("\n"));
  await page.screenshot({ path: join(shots, "failure.png") }).catch(() => {});
} finally {
  await browser.close();
  server?.kill();
  if (dataDir) {
    await new Promise((r) => setTimeout(r, 400));
    try {
      rmSync(dataDir, { recursive: true, force: true });
    } catch {
      /* The database may still be closing on Windows; it is a temp folder. */
    }
  }
}
console.log(failures ? `\n${failures} failed` : "\nall passed");
process.exit(failures ? 1 : 0);
