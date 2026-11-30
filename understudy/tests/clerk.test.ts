// The Clerk simulator, driven only through @clerk/backend.
import { createClerkClient } from "@clerk/backend";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { clerk as vendor } from "../src/sims/clerk.ts";
import { boot, ctl } from "./helpers.ts";

let env: Awaited<ReturnType<typeof boot>>;
let c: ReturnType<typeof createClerkClient>;
const sim = () => env.sim("clerk");

beforeAll(async () => {
  env = await boot([vendor], { clerk: "saas" });
  c = createClerkClient({ secretKey: "sk_test_understudy", apiUrl: sim().baseUrl });
});
afterAll(() => env.close());
beforeEach(async () => {
  await sim().reset("saas");
});

async function clerkError(p: Promise<unknown>) {
  const e = (await p.catch((x) => x)) as { status?: number; errors?: { code: string }[] };
  return { status: e.status, code: e.errors?.[0]?.code };
}

describe("users", () => {
  it("lists, filters, counts and creates users", async () => {
    const all = await c.users.getUserList({ limit: 10 });
    expect(all.totalCount).toBe(4);
    expect(all.data[0].emailAddresses[0].emailAddress).toBe("spam@bots.example");
    const ada = await c.users.getUserList({ emailAddress: ["ada@harbor.example"] });
    expect(ada.data.map((u) => u.firstName)).toEqual(["Ada"]);
    expect(ada.data[0].publicMetadata).toEqual({ plan: "pro" });
    const made = await c.users.createUser({ emailAddress: ["dana@harbor.example"], firstName: "Dana", password: "correct-horse-battery" });
    expect(made.passwordEnabled).toBe(true);
    expect(made.primaryEmailAddress?.emailAddress).toBe("dana@harbor.example");
    expect(await clerkError(c.users.createUser({ emailAddress: ["dana@harbor.example"] }))).toEqual({ status: 422, code: "form_identifier_exists" });
    expect(await clerkError(c.users.createUser({ emailAddress: ["x@harbor.example"], password: "short" }))).toEqual({ status: 422, code: "form_password_length_too_short" });
    expect(JSON.stringify((await ctl(sim(), "GET", "/state")).body)).not.toContain("correct-horse-battery");
  });

  it("merges metadata, bans and deletes", async () => {
    const [ben] = (await c.users.getUserList({ emailAddress: ["ben@harbor.example"] })).data;
    const after = await c.users.updateUserMetadata(ben.id, { publicMetadata: { plan: "pro", seats: 3 } });
    expect(after.publicMetadata).toEqual({ plan: "pro", seats: 3 });
    expect((await c.users.updateUserMetadata(ben.id, { publicMetadata: { seats: null } })).publicMetadata).toEqual({ plan: "pro" });
    expect((await c.users.banUser(ben.id)).banned).toBe(true);
    await c.users.deleteUser(ben.id);
    expect(await clerkError(c.users.getUser(ben.id))).toMatchObject({ status: 404 });
    const org = (await c.organizations.getOrganizationList()).data[0];
    expect((await c.organizations.getOrganizationMembershipList({ organizationId: org.id })).totalCount).toBe(1);
  });

  it("rejects a missing secret key", async () => {
    const r = await fetch(`${sim().baseUrl}/v1/users`);
    expect(r.status).toBe(401);
  });
});

describe("organizations and invitations", () => {
  it("creates an org with its creator as admin and guards the last admin", async () => {
    const [cleo] = (await c.users.getUserList({ emailAddress: ["cleo@lumen.example"] })).data;
    const org = await c.organizations.createOrganization({ name: "Lumen Co", createdBy: cleo.id });
    expect(org.slug).toBe("lumen-co");
    const members = await c.organizations.getOrganizationMembershipList({ organizationId: org.id });
    expect(members.data.map((m) => m.role)).toEqual(["org:admin"]);
    expect(await clerkError(c.organizations.updateOrganizationMembership({ organizationId: org.id, userId: cleo.id, role: "org:member" }))).toEqual({ status: 403, code: "organization_minimum_permissions_needed" });
    expect(await clerkError(c.organizations.createOrganizationMembership({ organizationId: org.id, userId: cleo.id, role: "org:member" }))).toEqual({ status: 422, code: "already_a_member_in_organization" });
  });

  it("invites, refuses duplicates, and revokes", async () => {
    const inv = await c.invitations.createInvitation({ emailAddress: "ops@harbor.example" });
    expect(inv.status).toBe("pending");
    expect(await clerkError(c.invitations.createInvitation({ emailAddress: "dev@harbor.example" }))).toEqual({ status: 422, code: "duplicate_record" });
    expect((await c.invitations.revokeInvitation(inv.id)).status).toBe("revoked");
    expect((await c.invitations.getInvitationList({ status: "pending" })).data.map((i) => i.emailAddress)).toEqual(["dev@harbor.example"]);
    expect((await ctl(sim(), "GET", "/events")).body.map((e: { type: string }) => e.type)).toEqual(["invitation.created", "invitation.revoked"]);
  });
});
