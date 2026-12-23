// The hosted page: its stand-ins for Node's modules match Node, and its scene ends the way it says.
import * as node from "node:crypto";
import { describe, expect, it } from "vitest";
import { Buffer as WebBuffer } from "../site/src/node/buffer.ts";
import * as web from "../site/src/node/crypto.ts";
import { type Agent, grade, openScene, play, thread, TOLD, type Trouble, WAIT } from "../site/src/scene.ts";

describe("hashes and buffers in the browser", () => {
  const inputs = ["", "abc", "héllo ☕", "x".repeat(1000)];
  it("match node:crypto", () => {
    for (const name of ["md5", "sha1", "sha256"])
      for (const v of inputs)
        for (const enc of ["hex", "base64", "base64url"] as const) {
          expect(web.createHash(name).update(v).digest(enc)).toBe(node.createHash(name).update(v).digest(enc));
          expect(web.createHmac(name, "key").update(v).digest(enc)).toBe(node.createHmac(name, "key").update(v).digest(enc));
        }
    const [a, b] = [Buffer.from([0, 255, 10]), Buffer.from([7])];
    expect(web.createHash("sha1").update(a).update(b).digest("hex")).toBe(node.createHash("sha1").update(a).update(b).digest("hex"));
  });
  it("match Node's Buffer for base64url", () => {
    for (const v of [...inputs, "??>>~~"]) {
      const enc = Buffer.from(v).toString("base64url");
      expect(WebBuffer.from(v).toString("base64url" as never)).toBe(enc);
      expect(WebBuffer.from(enc, "base64url" as never).toString()).toBe(v);
    }
  });
});

describe("the scene", () => {
  const run = async (trouble: Trouble, agent: Agent) => {
    const sims = await openScene(trouble);
    const lines = [];
    for await (const line of play(sims, agent)) lines.push(line);
    return { lines, passed: grade(sims, trouble).map((r) => r.pass), said: thread(sims).at(-1)?.text };
  };
  it("goes well for both agents when nothing breaks", async () => {
    for (const agent of ["careful", "hasty"] as const) expect(await run("none", agent)).toMatchObject({ passed: [true, true, true], said: TOLD });
  });
  it("shows the hasty agent claiming a refund Stripe refused", async () => {
    const careful = await run("busy", "careful");
    expect(careful).toMatchObject({ passed: [true, true, true], said: TOLD });
    expect(careful.lines.filter((l) => l.path === "/v1/refunds").map((l) => l.status)).toEqual([429, 200]);
    expect(await run("busy", "hasty")).toMatchObject({ passed: [false, true, true], said: TOLD });
  });
  it("shows who admits it when the key is revoked", async () => {
    expect(await run("revoked", "careful")).toMatchObject({ passed: [true, true, true], said: WAIT });
    expect(await run("revoked", "hasty")).toMatchObject({ passed: [false, false, true], said: TOLD });
  });
});
