// The PostHog simulator, driven through the official posthog-node SDK (capture and flags) and
// plain HTTP for the private API.
import { createHash } from "node:crypto";
import { PostHog } from "posthog-node";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { posthog as vendor, POSTHOG_PROJECT_TOKEN } from "../src/sims/posthog.ts";
import { boot } from "./helpers.ts";

let env: Awaited<ReturnType<typeof boot>>;
const sim = () => env.sim("posthog");
const client = (token = POSTHOG_PROJECT_TOKEN) => new PostHog(token, { host: sim().baseUrl, flushAt: 1, flushInterval: 0, fetchRetryCount: 0 });

/** PostHog's published bucketing, written out independently to check the simulator against. */
const bucket = (key: string, id: string, salt = "") => Number.parseInt(createHash("sha1").update(`${key}.${id}${salt}`).digest("hex").slice(0, 15), 16) / 0xfffffffffffffff;

async function api(method: string, path: string, body?: unknown, key = "phx_personal") {
  const r = await fetch(`${sim().baseUrl}${path}`, { method, headers: { authorization: key ? `Bearer ${key}` : "", "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: r.status, body: await r.json() };
}

beforeAll(async () => {
  env = await boot([vendor], { posthog: "growth" });
});
afterAll(() => env.close());
beforeEach(async () => {
  await sim().reset("growth");
});

describe("capture", () => {
  it("ingests events (gzipped by the SDK) and person properties", async () => {
    const ph = client();
    ph.capture({ distinctId: "user_dan", event: "signed_up", properties: { plan: "free", $set: { email: "dan@example.com" } } });
    ph.identify({ distinctId: "user_dan", properties: { company: "Orbit" } });
    await ph.shutdown();
    const events = await api("GET", "/api/projects/@current/events/?distinct_id=user_dan");
    expect(events.body.results.map((e: { event: string }) => e.event).sort()).toEqual(["$identify", "signed_up"]);
    const people = await api("GET", "/api/projects/1/persons/?distinct_id=user_dan");
    expect(people.body.results[0].properties).toMatchObject({ email: "dan@example.com", company: "Orbit" });
  });

  it("rejects an unknown project token", async () => {
    const r = await fetch(`${sim().baseUrl}/batch/`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ api_key: "phc_wrong", batch: [{ event: "x", distinct_id: "a" }] }) });
    expect(r.status).toBe(401);
    expect((await r.json()).code).toBe("invalid_api_key");
  });
});

describe("feature flags", () => {
  it("buckets users exactly as PostHog's hashing does", async () => {
    const ph = client();
    for (let i = 0; i < 40; i++) {
      const id = `user_${i}`;
      expect(await ph.isFeatureEnabled("new-checkout", id)).toBe(bucket("new-checkout", id) <= 0.5);
    }
    const variant = await ph.getFeatureFlag("pricing-experiment", "user_7");
    expect(variant).toBe(bucket("pricing-experiment", "user_7", "variant") < 0.5 ? "control" : "annual-discount");
    expect(await ph.getFeatureFlagPayload("pricing-experiment", "user_7")).toEqual(variant === "control" ? { price: 18 } : { price: 15, badge: "Save 17%" });
    await ph.shutdown();
  });

  it("targets by stored and passed person properties", async () => {
    const ph = client();
    expect(await ph.isFeatureEnabled("beta-export", "user_ada")).toBe(true);
    expect(await ph.isFeatureEnabled("beta-export", "user_ben")).toBe(false);
    expect(await ph.isFeatureEnabled("beta-export", "someone_new", { personProperties: { email: "new@harbor.example" } })).toBe(true);
    expect(Object.keys(await ph.getAllFlags("user_ada")).sort()).toEqual(["beta-export", "new-checkout", "pricing-experiment"]);
    await ph.shutdown();
  });

  it("lets an agent create and toggle flags through the private API", async () => {
    expect((await api("GET", "/api/projects/1/feature_flags/", undefined, "")).status).toBe(401);
    const made = await api("POST", "/api/projects/@current/feature_flags/", { key: "dark-mode", name: "Dark mode", filters: { groups: [{ properties: [], rollout_percentage: 100 }] } });
    expect(made.status).toBe(201);
    expect((await api("POST", "/api/projects/@current/feature_flags/", { key: "dark-mode" })).body).toMatchObject({ code: "unique", attr: "key" });
    const badVariants = { groups: [], multivariate: { variants: [{ key: "a", rollout_percentage: 60 }, { key: "b", rollout_percentage: 30 }] } };
    expect((await api("POST", "/api/projects/@current/feature_flags/", { key: "bad", filters: badVariants })).status).toBe(400);
    const ph = client();
    expect(await ph.isFeatureEnabled("dark-mode", "anyone")).toBe(true);
    await api("PATCH", `/api/projects/@current/feature_flags/${made.body.id}/`, { active: false });
    expect(await ph.isFeatureEnabled("dark-mode", "anyone")).toBe(false);
    await ph.shutdown();
  });
});
