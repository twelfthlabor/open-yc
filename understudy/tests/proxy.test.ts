// `understudy exec`: unmodified code that talks to the real API hosts lands on the simulators.
import { spawn } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = resolve(import.meta.dirname, "..");
const CA_DIR = mkdtempSync(join(tmpdir(), "understudy-ca-"));

function exec(args: string[]): Promise<{ code: number; out: string; err: string }> {
  return new Promise((ok) => {
    const p = spawn(process.execPath, [join(ROOT, "src/cli.ts"), "exec", "--port-base", "0", ...args], { cwd: ROOT, env: { ...process.env, UNDERSTUDY_CA_DIR: CA_DIR } });
    let out = "";
    let err = "";
    p.stdout.on("data", (d) => (out += d));
    p.stderr.on("data", (d) => (err += d));
    p.on("close", (code) => ok({ code: code ?? -1, out, err }));
  });
}

describe("understudy exec", () => {
  it("sends unmodified Microsoft Graph code, with its normal auth provider, to the Word simulator", async () => {
    const r = await exec(["--strict", "--", process.execPath, "scripts/unmodified-word.mjs"]);
    expect(JSON.parse(r.out.trim().split("\n").at(-1)!)).toEqual({ name: "Weekly ops note.docx", hits: ["Weekly ops note.docx"] });
    expect(r.code).toBe(0);
  }, 60_000);

  it("points unmodified Modal code at the gRPC simulator", async () => {
    const r = await exec(["--", process.execPath, "scripts/unmodified-modal.mjs"]);
    expect(JSON.parse(r.out.trim().split("\n").at(-1)!)).toEqual({ label: "refund", queued: 1 });
    expect(r.code).toBe(0);
  }, 60_000);

  it("sends SDKs and fetch to the simulators with no code change, then grades the run", async () => {
    const r = await exec(["--check", "examples/refund-case.json", "--", process.execPath, "scripts/unmodified-agent.mjs"]);
    expect(r.err).toContain("calls: stripe 4, slack 1, github 1, anthropic 1");
    expect(JSON.parse(r.out.trim().split("\n").at(-1)!)).toMatchObject({ customers: 3, issues: 3, reply: "text", balanceObject: "balance" });
    expect(r.err).toContain("pass  team_told_in_deploys");
    expect(r.code).toBe(0);
  }, 60_000);

  it("exits 1 when the checks fail even though the command succeeded", async () => {
    const dir = mkdtempSync(join(tmpdir(), "understudy-case-"));
    const strictCase = join(dir, "case.json");
    writeFileSync(strictCase, JSON.stringify({ checks: [{ id: "no_refunds", sim: "stripe", calls: { method: "POST", path: "/v1/refunds" }, count: 0 }] }));
    const r = await exec(["--check", strictCase, "--", process.execPath, "scripts/unmodified-agent.mjs"]);
    expect(r.err).toContain("FAIL  no_refunds  actual 1, expected = 0");
    expect(r.code).toBe(1);
  }, 60_000);

  it("catches Google client media uploads that ignore a client-wide rootUrl", async () => {
    const r = await exec(["--strict", "--", process.execPath, "scripts/unmodified-drive.mjs"]);
    expect(JSON.parse(r.out.trim().split("\n").at(-1)!)).toEqual({ name: "upload-check.txt", size: "26", content: "uploaded through the proxy", mailbox: "agent@harbor.example" });
    expect(r.err).toContain("gmail 1, drive 2");
    expect(r.code).toBe(0);
  }, 60_000);

  it("refuses hosts no simulator answers for in strict mode", async () => {
    const dir = mkdtempSync(join(tmpdir(), "understudy-strict-"));
    const script = join(dir, "other.mjs");
    writeFileSync(script, `try { await fetch("https://example.com/"); console.log("reached"); } catch (e) { console.log("refused:", e.cause?.code ?? e.message); }`);
    const r = await exec(["--strict", "--", process.execPath, script]);
    expect(r.out).toContain("refused");
    expect(r.out).not.toContain("reached");
  }, 60_000);
});
