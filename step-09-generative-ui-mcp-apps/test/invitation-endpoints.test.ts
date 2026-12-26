import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { fetchFromWorker, signUpTestUser } from "./helpers";

// Better Auth's organization plugin ships its own invitation endpoints under
// /api/auth/organization/*. Our own /accept-invitation route (src/members.ts)
// refuses an unverified email, but the built-in one did not, so a stranger
// could sign up with an invited address (sign-up never proves the address)
// and join someone else's company through it. These tests use only D1 (no
// Neon): the invitation row is written straight into the auth database.

async function userIdByEmail(email: string): Promise<string> {
  const row = await env.AUTH_DB.prepare("select id from user where email = ?").bind(email).first<{ id: string }>();
  if (!row) throw new Error(`No user ${email}`);
  return row.id;
}

async function personalOrgId(userId: string): Promise<string> {
  const row = await env.AUTH_DB.prepare("select organizationId from member where userId = ?")
    .bind(userId)
    .first<{ organizationId: string }>();
  if (!row) throw new Error(`No company for ${userId}`);
  return row.organizationId;
}

/** Company A's admin invites `email`; returns the invitation and company IDs. */
async function inviteInto(adminEmail: string, email: string): Promise<{ invitationId: string; orgId: string }> {
  const adminId = await userIdByEmail(adminEmail);
  const orgId = await personalOrgId(adminId);
  const invitationId = crypto.randomUUID();
  const expiresAt = new Date(Date.now() + 60 * 60 * 1000).toISOString();
  await env.AUTH_DB.prepare(
    "insert into invitation (id, organizationId, email, role, status, expiresAt, createdAt, inviterId) values (?, ?, ?, 'member', 'pending', ?, ?, ?)",
  )
    .bind(invitationId, orgId, email, expiresAt, new Date().toISOString(), adminId)
    .run();
  return { invitationId, orgId };
}

async function isMember(userId: string, orgId: string): Promise<boolean> {
  const row = await env.AUTH_DB.prepare("select id from member where userId = ? and organizationId = ?")
    .bind(userId, orgId)
    .first();
  return row !== null;
}

function authRequest(path: string, cookie: string, method: "GET" | "POST", body?: unknown): Request {
  const authBase = env.BETTER_AUTH_URL;
  return new Request(`${authBase}/api/auth${path}`, {
    method,
    headers: { "content-type": "application/json", cookie, origin: authBase },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

describe("built-in Better Auth invitation endpoints", () => {
  it("an unverified account cannot join a company through POST /api/auth/organization/accept-invitation", async () => {
    const admin = await signUpTestUser();
    const stranger = await signUpTestUser();
    const strangerId = await userIdByEmail(stranger.email);
    const { invitationId, orgId } = await inviteInto(admin.email, stranger.email);

    // Sign-up does not verify the address, so the stranger is unverified.
    const verified = await env.AUTH_DB.prepare("select emailVerified from user where id = ?")
      .bind(strangerId)
      .first<{ emailVerified: number }>();
    expect(verified?.emailVerified).toBe(0);

    const response = await fetchFromWorker(
      authRequest("/organization/accept-invitation", stranger.sessionCookie, "POST", { invitationId }),
    );

    expect(response.ok).toBe(false);
    expect(await isMember(strangerId, orgId)).toBe(false);
  });

  it("the other built-in invitation endpoints are closed too (only /accept-invitation is the way in)", async () => {
    const admin = await signUpTestUser();
    const invitee = await signUpTestUser();
    const { invitationId } = await inviteInto(admin.email, invitee.email);

    const calls: Array<[string, Request]> = [
      ["reject-invitation", authRequest("/organization/reject-invitation", invitee.sessionCookie, "POST", { invitationId })],
      ["get-invitation", authRequest(`/organization/get-invitation?id=${invitationId}`, invitee.sessionCookie, "GET")],
      ["list-user-invitations", authRequest("/organization/list-user-invitations", invitee.sessionCookie, "GET")],
    ];
    for (const [name, request] of calls) {
      const response = await fetchFromWorker(request);
      expect(response.status, name).toBe(404);
    }

    // The rejected-invitation call must not have changed anything either.
    const row = await env.AUTH_DB.prepare("select status from invitation where id = ?")
      .bind(invitationId)
      .first<{ status: string }>();
    expect(row?.status).toBe("pending");
  });
});
