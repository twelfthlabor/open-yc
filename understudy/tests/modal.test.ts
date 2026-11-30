// The Modal simulator, driven only through the official `modal` JavaScript SDK over real gRPC.
import { ModalClient, NotFoundError, QueueEmptyError, RemoteError } from "modal";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { modal as vendor } from "../src/sims/modal.ts";
import { boot, ctl } from "./helpers.ts";

let env: Awaited<ReturnType<typeof boot>>;
let modal: ModalClient;
const sim = () => env.sim("modal");

beforeAll(async () => {
  env = await boot([vendor], { modal: "workspace" });
  // The SDK reads its server from MODAL_SERVER_URL when a client is constructed.
  process.env.MODAL_SERVER_URL = sim().baseUrl;
  modal = new ModalClient({ tokenId: "ak-understudy", tokenSecret: "as-understudy", maxRetries: 0, timeoutMs: 10_000 });
});
afterAll(async () => {
  modal?.close();
  await env.close();
});
beforeEach(async () => {
  await sim().reset("workspace");
});

describe("functions", () => {
  it("calls deployed Functions with CBOR arguments and results", async () => {
    const embed = await modal.functions.fromName("harbor-ml", "embed");
    const v1 = await embed.remote(["double charge on order 1042"]);
    expect(v1).toHaveLength(8);
    expect(await embed.remote(["double charge on order 1042"])).toEqual(v1);
    const classify = await modal.functions.fromName("harbor-ml", "classify_ticket");
    expect(await classify.remote([], { text: "I want my money back" })).toEqual({ label: "refund" });
    await expect(modal.functions.fromName("harbor-ml", "nope")).rejects.toBeInstanceOf(NotFoundError);
  });

  it("retries an internal failure, and surfaces remote errors and timeouts", async () => {
    const ocr = await modal.functions.fromName("harbor-ml", "flaky_ocr");
    expect(await ocr.remote(["scan.png"])).toEqual({ text: "INVOICE 1042 TOTAL $36.00" });
    const retries = (await ctl(sim(), "GET", "/events")).body.filter((e: { type: string }) => e.type === "function.retry");
    expect(retries).toHaveLength(1);
    const csv = await modal.functions.fromName("harbor-ml", "validate_csv");
    const e = await csv.remote(["a,b"]).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(RemoteError);
    expect(String((e as Error).message)).toContain("row 3 has 4 columns");
    const train = await modal.functions.fromName("harbor-ml", "train");
    await expect(train.remote([])).rejects.toThrow(/Timeout/);
  });

  it("finishes a spawned call only when the simulated clock passes its duration", async () => {
    const summarize = await modal.functions.fromName("harbor-ml", "summarize");
    const call = await summarize.spawn(["ticket 1042"]);
    await expect(call.get({ timeoutMs: 300 })).rejects.toThrow(/Timeout/);
    await ctl(sim(), "POST", "/clock", { advance: "31s" });
    expect(await call.get({ timeoutMs: 2000 })).toBe("Customer wants a refund for a double charge.");
  });
});

describe("queues and secrets", () => {
  it("puts, counts and gets, and reports an empty queue", async () => {
    const q = await modal.queues.fromName("jobs");
    await q.put({ ticket: 1042, action: "refund" });
    await q.put({ ticket: 1043, action: "reply" });
    expect(await q.len()).toBe(2);
    expect(await q.get()).toEqual({ ticket: 1042, action: "refund" });
    expect(await q.get()).toEqual({ ticket: 1043, action: "reply" });
    await expect(q.get({ timeoutMs: 200 })).rejects.toBeInstanceOf(QueueEmptyError);
    await expect(modal.queues.fromName("missing")).rejects.toBeInstanceOf(NotFoundError);
  });

  it("looks up secrets by name", async () => {
    expect((await modal.secrets.fromName("openai-key")).secretId).toMatch(/^st-/);
    await expect(modal.secrets.fromName("nope")).rejects.toBeInstanceOf(NotFoundError);
  });
});

describe("sandboxes", () => {
  it("runs scripted and built-in commands without touching the host, then terminates", async () => {
    const app = await modal.apps.fromName("agent-runs", { createIfMissing: true });
    const sb = await modal.sandboxes.create(app, modal.images.fromRegistry("python:3.13"));
    const run = async (cmd: string[]) => {
      const p = await sb.exec(cmd);
      return { out: await p.stdout.readText(), err: await p.stderr.readText(), code: await p.wait() };
    };
    expect(await run(["python", "--version"])).toEqual({ out: "Python 3.13.1\n", err: "", code: 0 });
    expect(await run(["sh", "-c", "echo refund issued > /work/log.txt && echo done >> /work/log.txt && cat /work/log.txt"])).toEqual({ out: "refund issued\ndone\n", err: "", code: 0 });
    expect((await run(["pytest", "-q"])).code).toBe(1);
    expect(await run(["rm", "-rf", "/"])).toEqual({ out: "", err: "sh: 1: rm: not found\n", code: 127 });
    expect(await sb.poll()).toBeNull();
    await sb.terminate();
    expect(await sb.poll()).toBe(137);
    const types = (await ctl(sim(), "GET", "/events")).body.map((e: { type: string }) => e.type).filter((t: string) => t.startsWith("sandbox."));
    expect(types).toEqual(["sandbox.created", "sandbox.exec", "sandbox.exec", "sandbox.exec", "sandbox.exec", "sandbox.terminated"]);
  });

  it("times a sandbox out on the simulated clock", async () => {
    const app = await modal.apps.fromName("agent-runs", { createIfMissing: true });
    const sb = await modal.sandboxes.create(app, modal.images.fromRegistry("python:3.13"), { timeoutMs: 60_000 });
    await ctl(sim(), "POST", "/clock", { advance: "2m" });
    expect(await sb.poll()).toBe(124);
  });
});

describe("transport", () => {
  it("logs gRPC calls like any other request, and rejects bad tokens", async () => {
    await modal.functions.fromName("harbor-ml", "embed");
    const calls = (await ctl(sim(), "GET", "/calls")).body.map((c: { path: string }) => c.path);
    expect(calls).toContain("/modal.client.ModalClient/FunctionGet");
    const bad = new ModalClient({ tokenId: "nope", tokenSecret: "nope", maxRetries: 0, timeoutMs: 5000 });
    await expect(bad.functions.fromName("harbor-ml", "embed")).rejects.toThrow(/Invalid token/);
    bad.close();
  });
});
