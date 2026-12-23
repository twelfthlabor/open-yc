// The parity checker: its schema validator, its live-response diff, and an offline run against
// GitHub's published OpenAPI spec (no network).
import { describe, expect, it } from "vitest";
import { runParity, shapeDiff, summarize, validate } from "../src/parity.ts";

describe("validate", () => {
  const user = { type: "object", required: ["login", "id"], properties: { login: { type: "string" }, id: { type: "integer" } } };

  it("counts required fields, types and enums", () => {
    const schema = { type: "object", required: ["state", "user"], properties: { state: { type: "string", enum: ["open", "closed"] }, user: user } };
    expect(validate({ state: "open", user: { login: "mona", id: 1 } }, schema).failures).toEqual([]);
    const bad = validate({ state: "merged", user: { login: 7 } }, schema);
    expect(bad.failures.map((f) => f.path)).toEqual(["$.state", "$.user.id", "$.user.login"]);
  });

  it("lets a nullable wrapper accept null before checking what it wraps", () => {
    expect(validate(null, { nullable: true, allOf: [user] }).failures).toEqual([]);
    expect(validate(null, { allOf: [user] }).failures).toHaveLength(1);
  });

  it("passes oneOf when any branch fits", () => {
    const label = { oneOf: [{ type: "string" }, user] };
    expect(validate("bug", label).failures).toEqual([]);
    expect(validate({ login: "x", id: 2 }, label).failures).toEqual([]);
    expect(validate(42, label).failures).toHaveLength(1);
  });
});

describe("shapeDiff", () => {
  it("reports fields missing from the simulator, extra fields, and type changes", () => {
    const live = { id: 1, name: "a", tags: [{ k: "x" }], owner: null };
    const sim = { id: "1", tags: [{ k: "y", extra: true }], owner: { login: "m" }, sim_only: 1 };
    const r = shapeDiff(live, sim);
    expect(r.failures.map((f) => f.path).sort()).toEqual(["$.id", "$.name", "$.sim_only", "$.tags[0].extra"]);
  });
});

it("finds the GitHub simulator fully consistent with GitHub's published spec", async () => {
  const { probes } = await runParity({ live: false });
  const [spec] = summarize(probes);
  expect(spec.key).toBe("github spec");
  expect(spec.checks).toBeGreaterThan(1000);
  expect(probes.flatMap((p) => p.failures)).toEqual([]);
}, 60_000);
