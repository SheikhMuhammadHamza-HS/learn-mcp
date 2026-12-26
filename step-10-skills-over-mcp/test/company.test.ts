import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { acceptInvitation } from "../src/members";
import { DEFAULT_SETTINGS, settingsCacheKey } from "../src/settings";
import {
  callTool,
  connectAsCompany,
  createSecondTestAccount,
  fetchFromWorker,
  rawMcpPost,
  type TestAccount,
} from "./helpers";

function text(result: { content: unknown }): string {
  return (result.content as Array<{ text: string }>)[0].text;
}

async function verifyEmail(userId: string): Promise<void> {
  await env.AUTH_DB.prepare("update user set emailVerified = 1 where id = ?").bind(userId).run();
}

async function demote(account: TestAccount): Promise<void> {
  await env.AUTH_DB.prepare("update member set role = 'member' where userId = ? and organizationId = ?")
    .bind(account.userId, account.orgId)
    .run();
}

/** `member` joins `admin`'s company through a real invitation, and gets a token for it. */
async function joinAs(admin: TestAccount, member: TestAccount): Promise<TestAccount> {
  const invited = await callTool("invite_member", { email: member.email, role: "member" }, admin.token);
  expect(invited.isError).toBeFalsy();
  const { invitationId } = invited.structuredContent as { invitationId: string };
  await verifyEmail(member.userId);
  const accepted = await acceptInvitation({ id: member.userId, email: member.email, emailVerified: true }, invitationId);
  expect(accepted.ok).toBe(true);
  return connectAsCompany(member, admin.orgId);
}

describe("choosing the company at connect time", () => {
  it("a user in two companies gets a token for the one they choose, and only one they belong to", async () => {
    const admin = await createSecondTestAccount();
    const person = await createSecondTestAccount();
    const personalOrgId = person.orgId;

    const inAdminsCompany = await joinAs(admin, person);
    expect(inAdminsCompany.orgId).toBe(admin.orgId);

    const backInOwn = await connectAsCompany(person, personalOrgId);
    expect(backInOwn.orgId).toBe(personalOrgId);

    const stranger = await createSecondTestAccount();
    await expect(connectAsCompany(person, stranger.orgId)).rejects.toThrow();
  });
});

describe("list_my_companies", () => {
  it("lists every company the user belongs to and marks the one this token speaks for", async () => {
    const admin = await createSecondTestAccount();
    const person = await createSecondTestAccount();

    const alone = await callTool("list_my_companies", {}, person.token);
    const aloneList = (alone.structuredContent as { companies: Array<{ current: boolean }> }).companies;
    expect(aloneList).toHaveLength(1);
    expect(aloneList[0].current).toBe(true);

    await joinAs(admin, person);
    const both = await callTool("list_my_companies", {}, person.token);
    const companies = (both.structuredContent as { companies: Array<{ role: string; current: boolean }> }).companies;
    expect(companies).toHaveLength(2);
    expect(companies.filter((c) => c.current)).toHaveLength(1);
    expect(companies.map((c) => c.role).sort()).toEqual(["admin", "member"]);
    expect(text(both).toLowerCase()).toContain("connect again");
  });
});

describe("invite_member", () => {
  it("an admin gets an invitation and a link to pass on; asking twice returns the same one", async () => {
    const admin = await createSecondTestAccount();
    const first = await callTool("invite_member", { email: "New.Person@Example.com" }, admin.token);
    expect(first.isError).toBeFalsy();
    const invitation = first.structuredContent as {
      invitationId: string;
      email: string;
      role: string;
      acceptUrl: string;
      alreadyInvited: boolean;
    };
    expect(invitation.email).toBe("new.person@example.com");
    expect(invitation.role).toBe("member");
    expect(invitation.alreadyInvited).toBe(false);
    expect(invitation.acceptUrl).toContain(`/accept-invitation?id=${invitation.invitationId}`);

    const row = await env.AUTH_DB.prepare("select organizationId, status, inviterId from invitation where id = ?")
      .bind(invitation.invitationId)
      .first<{ organizationId: string; status: string; inviterId: string }>();
    expect(row).toEqual({ organizationId: admin.orgId, status: "pending", inviterId: admin.userId });

    const again = await callTool("invite_member", { email: "new.person@example.com" }, admin.token);
    const repeat = again.structuredContent as { invitationId: string; alreadyInvited: boolean };
    expect(repeat.invitationId).toBe(invitation.invitationId);
    expect(repeat.alreadyInvited).toBe(true);
  });

  it("refuses a member with a 403, and a bad email or someone already in the company", async () => {
    const admin = await createSecondTestAccount();
    const person = await createSecondTestAccount();

    const badEmail = await callTool("invite_member", { email: "not-an-email" }, admin.token);
    expect(badEmail.isError).toBe(true);

    const member = await joinAs(admin, person);
    const already = await callTool("invite_member", { email: person.email }, admin.token);
    expect(already.isError).toBe(true);
    expect(text(already)).toContain("already a member");

    const denied = await callTool("invite_member", { email: "someone@example.com" }, member.token);
    expect(denied.isError).toBe(true);
    expect(text(denied)).toContain("403");
  });
});

describe("accepting an invitation", () => {
  async function invite(admin: TestAccount, email: string): Promise<string> {
    const result = await callTool("invite_member", { email }, admin.token);
    return (result.structuredContent as { invitationId: string }).invitationId;
  }

  it("works only for a signed-in user whose verified email matches, and only once", async () => {
    const admin = await createSecondTestAccount();
    const person = await createSecondTestAccount();
    const other = await createSecondTestAccount();
    const invitationId = await invite(admin, person.email);

    const asOther = await acceptInvitation({ id: other.userId, email: other.email, emailVerified: true }, invitationId);
    expect(asOther.ok).toBe(false);

    // Right address, but nobody has proved they own it.
    const unverified = await acceptInvitation({ id: person.userId, email: person.email, emailVerified: false }, invitationId);
    expect(unverified.ok).toBe(false);
    expect(unverified.ok === false && unverified.message).toContain("not verified");

    const ok = await acceptInvitation({ id: person.userId, email: person.email.toUpperCase(), emailVerified: true }, invitationId);
    expect(ok.ok).toBe(true);
    const member = await env.AUTH_DB.prepare("select role from member where userId = ? and organizationId = ?")
      .bind(person.userId, admin.orgId)
      .first<{ role: string }>();
    expect(member?.role).toBe("member");

    const twice = await acceptInvitation({ id: person.userId, email: person.email, emailVerified: true }, invitationId);
    expect(twice.ok).toBe(false);
  });

  it("refuses an expired invitation and an invitation that does not exist", async () => {
    const admin = await createSecondTestAccount();
    const person = await createSecondTestAccount();
    const invitationId = await invite(admin, person.email);
    await env.AUTH_DB.prepare("update invitation set expiresAt = ? where id = ?")
      .bind(new Date(0).toISOString(), invitationId)
      .run();
    const user = { id: person.userId, email: person.email, emailVerified: true };
    const expired = await acceptInvitation(user, invitationId);
    expect(expired.ok === false && expired.message).toContain("expired");
    const missing = await acceptInvitation(user, "no-such-invitation");
    expect(missing.ok).toBe(false);
  });

  it("the accept page endpoint needs this site as the origin and a signed-in session", async () => {
    const admin = await createSecondTestAccount();
    const person = await createSecondTestAccount();
    const invitationId = await invite(admin, person.email);
    await verifyEmail(person.userId);
    const origin = new URL(env.BETTER_AUTH_URL).origin;
    const post = (headers: Record<string, string>) =>
      fetchFromWorker(
        new Request(`${origin}/accept-invitation`, {
          method: "POST",
          headers: { "content-type": "application/json", ...headers },
          body: JSON.stringify({ invitationId }),
        }),
      );

    expect((await post({ cookie: person.sessionCookie })).status).toBe(403);
    expect((await post({ origin: "https://evil.example" , cookie: person.sessionCookie })).status).toBe(403);
    expect((await post({ origin })).status).toBe(401);

    const accepted = await post({ origin, cookie: person.sessionCookie });
    expect(accepted.status).toBe(200);
    expect(((await accepted.json()) as { organizationName: string }).organizationName).toBeTruthy();
  });
});

describe("remove_member", () => {
  it("a removed member loses access on their very next call, and their other company still works", async () => {
    const admin = await createSecondTestAccount();
    const person = await createSecondTestAccount();
    const inAdminsCompany = await joinAs(admin, person);

    expect((await rawMcpPost(inAdminsCompany.token)).status).toBe(200);

    const removed = await callTool("remove_member", { email: person.email }, admin.token);
    expect(removed.isError).toBeFalsy();

    const after = await rawMcpPost(inAdminsCompany.token);
    expect(after.status).toBe(403);
    expect(((await after.json()) as { error_description: string }).error_description).toContain("no longer a member");

    // Their own company is untouched.
    expect((await rawMcpPost(person.token)).status).toBe(200);
  });

  it("refuses a member, an unknown email and removing yourself", async () => {
    const admin = await createSecondTestAccount();
    const person = await createSecondTestAccount();
    const member = await joinAs(admin, person);

    const denied = await callTool("remove_member", { email: admin.email }, member.token);
    expect(denied.isError).toBe(true);
    expect(text(denied)).toContain("403");

    const unknown = await callTool("remove_member", { email: "nobody@example.com" }, admin.token);
    expect(unknown.isError).toBe(true);

    const self = await callTool("remove_member", { email: admin.email }, admin.token);
    expect(self.isError).toBe(true);
    expect(text(self)).toContain("yourself");
  });

  it("cannot remove a member of another company by naming their email", async () => {
    const adminA = await createSecondTestAccount();
    const adminB = await createSecondTestAccount();
    const result = await callTool("remove_member", { email: adminB.email }, adminA.token);
    expect(result.isError).toBe(true);
    const stillThere = await env.AUTH_DB.prepare("select id from member where userId = ? and organizationId = ?")
      .bind(adminB.userId, adminB.orgId)
      .first();
    expect(stillThere).not.toBeNull();
  });
});

describe("company settings", () => {
  it("start as the defaults, change only what is sent, and clear the cache on update", async () => {
    const admin = await createSecondTestAccount();
    const key = settingsCacheKey({ orgId: admin.orgId });
    expect(key).toBe(`org:${admin.orgId}:settings`);

    const first = await callTool("get_company_settings", {}, admin.token);
    expect((first.structuredContent as { settings: unknown }).settings).toEqual(DEFAULT_SETTINGS);
    expect(await env.SETTINGS.get(key)).not.toBeNull();

    const updated = await callTool("update_company_settings", { currency: "PKR", fiscalYearStartMonth: 7 }, admin.token);
    expect(updated.isError).toBeFalsy();
    expect(await env.SETTINGS.get(key)).toBeNull();

    const next = await callTool("get_company_settings", {}, admin.token);
    expect((next.structuredContent as { settings: unknown }).settings).toEqual({
      currency: "PKR",
      fiscalYearStartMonth: 7,
      salesThreshold: DEFAULT_SETTINGS.salesThreshold,
    });
  });

  it("refuses bad values, an empty update and a member, and changes nothing", async () => {
    const admin = await createSecondTestAccount();
    const person = await createSecondTestAccount();
    const member = await joinAs(admin, person);

    for (const bad of [{ currency: "pkr" }, { fiscalYearStartMonth: 13 }, { salesThreshold: -1 }, {}]) {
      const result = await callTool("update_company_settings", bad, admin.token);
      expect(result.isError, JSON.stringify(bad)).toBe(true);
    }

    const denied = await callTool("update_company_settings", { currency: "EUR" }, member.token);
    expect(denied.isError).toBe(true);
    expect(text(denied)).toContain("403");

    // A member may read them, and nothing above changed them.
    const read = await callTool("get_company_settings", {}, member.token);
    expect((read.structuredContent as { settings: unknown }).settings).toEqual(DEFAULT_SETTINGS);
  });

  it("one company's settings and cache entry are invisible to another", async () => {
    const a = await createSecondTestAccount();
    const b = await createSecondTestAccount();
    await callTool("update_company_settings", { currency: "GBP", salesThreshold: 5 }, a.token);
    await callTool("get_company_settings", {}, a.token);

    const seenByB = await callTool("get_company_settings", {}, b.token);
    expect((seenByB.structuredContent as { settings: unknown }).settings).toEqual(DEFAULT_SETTINGS);
    expect(settingsCacheKey({ orgId: a.orgId })).not.toBe(settingsCacheKey({ orgId: b.orgId }));
    expect(JSON.parse((await env.SETTINGS.get(settingsCacheKey({ orgId: b.orgId }))) ?? "null")).toEqual(DEFAULT_SETTINGS);
  });
});
