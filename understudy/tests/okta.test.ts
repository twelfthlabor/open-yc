// The Okta simulator, driven only through @okta/okta-sdk-nodejs.
import { Client } from "@okta/okta-sdk-nodejs";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { okta as vendor } from "../src/sims/okta.ts";
import { boot, ctl } from "./helpers.ts";

let env: Awaited<ReturnType<typeof boot>>;
let client: Client;
const sim = () => env.sim("okta");

beforeAll(async () => {
  env = await boot([vendor], { okta: "workforce" });
  client = new Client({ orgUrl: sim().baseUrl, token: "understudy-token" });
});
afterAll(() => env.close());
beforeEach(async () => {
  await sim().reset("workforce");
});

async function all<T>(collection: AsyncIterable<T | null>) {
  const out: T[] = [];
  for await (const x of collection) if (x) out.push(x);
  return out;
}

async function code(p: Promise<unknown>) {
  const e = (await p.catch((x) => x)) as { status?: number; errorCode?: string };
  return `${e.status} ${e.errorCode}`;
}

const profile = (first: string) => ({ firstName: first, lastName: "Lane", email: `${first.toLowerCase()}@harbor.example`, login: `${first.toLowerCase()}@harbor.example` });

describe("users", () => {
  it("searches with SCIM expressions and pages through Link headers", async () => {
    const eng = await all(await client.userApi.listUsers({ search: 'profile.department eq "Engineering" and status eq "ACTIVE"' }));
    expect(eng.map((u) => u.profile?.firstName)).toEqual(["Ada"]);
    const listed = await all(await client.userApi.listUsers({ limit: 2 }));
    expect(listed.map((u) => u.profile?.firstName)).toEqual(["Ada", "Ben", "Cleo", "Dev"]);
    const gone = await all(await client.userApi.listUsers({ filter: 'status eq "DEPROVISIONED"' }));
    expect(gone.map((u) => u.profile?.firstName)).toEqual(["Eli"]);
    expect(await code(all(await client.userApi.listUsers({ search: "profile.department zz 1" })))).toBe("400 E0000031");
  });

  it("creates with the password policy, then runs the lifecycle", async () => {
    expect(await code(client.userApi.createUser({ body: { profile: profile("Fay"), credentials: { password: { value: "short" } } } }))).toBe("400 E0000001");
    expect(await code(client.userApi.createUser({ body: { profile: profile("Fay"), credentials: { password: { value: "Fay-Rules-123" } } } }))).toBe("400 E0000001");
    expect(await code(client.userApi.createUser({ body: { profile: profile("Ada") } }))).toBe("400 E0000001");
    const fay = await client.userApi.createUser({ body: { profile: profile("Fay"), credentials: { password: { value: "Harbor-Coffee-42" } } } });
    expect(fay.status).toBe("ACTIVE");
    const staged = await client.userApi.createUser({ body: { profile: profile("Gus") }, activate: false });
    expect(staged.status).toBe("STAGED");
    await client.userApi.activateUser({ userId: staged.id!, sendEmail: true });
    expect((await client.userApi.getUser({ userId: "gus@harbor.example" })).status).toBe("PROVISIONED");
    await client.userApi.suspendUser({ userId: fay.id! });
    expect(await code(client.userApi.suspendUser({ userId: fay.id! }))).toBe("400 E0000001");
    await client.userApi.unsuspendUser({ userId: fay.id! });
    expect(await code(client.userApi.activateUser({ userId: fay.id!, sendEmail: false }))).toBe("403 E0000016");
    // Deleting twice: the first deactivates, the second removes.
    await client.userApi.deleteUser({ userId: fay.id! });
    expect((await client.userApi.getUser({ userId: fay.id! })).status).toBe("DEPROVISIONED");
    await client.userApi.deleteUser({ userId: fay.id! });
    expect(await code(client.userApi.getUser({ userId: fay.id! }))).toBe("404 E0000007");
    expect(JSON.stringify((await ctl(sim(), "GET", "/state")).body)).not.toContain("Harbor-Coffee-42");
  });

  it("updates profiles partially", async () => {
    const [ben] = await all(await client.userApi.listUsers({ q: "ben" }));
    const after = await client.userApi.updateUser({ userId: ben.id!, user: { profile: { ...ben.profile!, title: "Account Executive" } } as never });
    expect(after.profile?.title).toBe("Account Executive");
  });
});

describe("groups and the system log", () => {
  it("manages membership and records it in the System Log", async () => {
    const ops = await client.groupApi.createGroup({ group: { profile: { name: "On-call", description: "Pager rota" } } });
    const [ada] = await all(await client.userApi.listUsers({ q: "ada" }));
    await client.groupApi.assignUserToGroup({ groupId: ops.id!, userId: ada.id! });
    expect((await all(await client.groupApi.listGroupUsers({ groupId: ops.id! }))).map((u) => u.profile?.firstName)).toEqual(["Ada"]);
    expect((await all(await client.userApi.listUserGroups({ userId: ada.id! }))).map((g) => g.profile?.name).sort()).toEqual(["Engineering", "On-call"]);
    await client.groupApi.unassignUserFromGroup({ groupId: ops.id!, userId: ada.id! });
    const logs = await all(await client.systemLogApi.listLogEvents({ filter: `target.id eq "${ada.id}"` }));
    expect(logs.map((l) => l.eventType)).toEqual(["group.user_membership.add", "group.user_membership.remove"]);
    expect(await code(client.groupApi.createGroup({ group: { profile: { name: "Sales" } } }))).toBe("400 E0000001");
  });
});
