import { env } from "cloudflare:workers";
import { auth } from "./auth";
import type { TenantContext } from "./tenant";

// Company membership: who is in a company, inviting people and removing
// them. The data lives in Better Auth's own D1 tables (member, invitation).
//
// Better Auth's organization endpoints expect a signed-in browser session,
// not the connector's OAuth token, so these functions write through its
// database adapter instead (`(await auth.$context).adapter`). That bypasses
// the plugin's own permission checks, so every function here that changes
// anything takes the TenantContext and the callers (the tools) check the
// admin role first. The company is always tenant.orgId, never an argument.

export const MEMBER_ROLES = ["member", "admin"] as const;
export type MemberRole = (typeof MEMBER_ROLES)[number];

const INVITATION_DAYS = 7;

export type MemberResult<T> = { ok: true; value: T } | { ok: false; message: string };

function fail(message: string): { ok: false; message: string } {
  return { ok: false, message };
}

function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

export interface CompanySummary {
  id: string;
  name: string;
  role: string;
}

/** Every company the user belongs to, oldest first. Read from the user's own memberships, so it can never list someone else's. */
export async function listCompaniesFor(userId: string): Promise<CompanySummary[]> {
  const result = await env.AUTH_DB.prepare(
    `select o.id as id, o.name as name, m.role as role
     from member m join organization o on o.id = m.organizationId
     where m.userId = ?
     order by m.createdAt asc`,
  )
    .bind(userId)
    .all<CompanySummary>();
  return result.results;
}

export interface InvitationSummary {
  invitationId: string;
  email: string;
  role: MemberRole;
  expiresAt: string;
  alreadyInvited: boolean;
}

/**
 * Invites an email address to the caller's company. No email is sent: the
 * admin passes the returned invitationId to the person (the accept link is
 * /accept-invitation?id=<invitationId>). Inviting the same address twice
 * returns the same pending invitation.
 */
export async function inviteMember(
  tenant: TenantContext,
  emailInput: string,
  role: MemberRole,
): Promise<MemberResult<InvitationSummary>> {
  const email = normalizeEmail(emailInput);

  const existingMember = await env.AUTH_DB.prepare(
    `select m.id from member m join user u on u.id = m.userId
     where m.organizationId = ? and lower(u.email) = ?`,
  )
    .bind(tenant.orgId, email)
    .first();
  if (existingMember) return fail(`${email} is already a member of your company.`);

  const pending = await env.AUTH_DB.prepare(
    `select id, role, expiresAt from invitation
     where organizationId = ? and lower(email) = ? and status = 'pending'
     order by createdAt desc`,
  )
    .bind(tenant.orgId, email)
    .all<{ id: string; role: string | null; expiresAt: string | number }>();
  const stillValid = pending.results.find((row) => new Date(row.expiresAt).getTime() > Date.now());
  if (stillValid) {
    return {
      ok: true,
      value: {
        invitationId: stillValid.id,
        email,
        role: stillValid.role === "admin" ? "admin" : "member",
        expiresAt: new Date(stillValid.expiresAt).toISOString(),
        alreadyInvited: true,
      },
    };
  }

  const { adapter } = await auth.$context;
  const expiresAt = new Date(Date.now() + INVITATION_DAYS * 24 * 60 * 60 * 1000);
  const created = await adapter.create<{ id: string }>({
    model: "invitation",
    data: {
      organizationId: tenant.orgId,
      email,
      role,
      status: "pending",
      expiresAt,
      createdAt: new Date(),
      inviterId: tenant.userId,
    },
  });
  return {
    ok: true,
    value: { invitationId: created.id, email, role, expiresAt: expiresAt.toISOString(), alreadyInvited: false },
  };
}

export interface RemovedMember {
  email: string;
  name: string;
  role: string;
}

/**
 * Removes a member (found by email) from the caller's company. The member's
 * next call is refused, because src/tenant.ts re-reads membership on every
 * request. Refuses to remove yourself or the company's last admin, so a
 * company can never be left with nobody who can manage it.
 */
export async function removeMember(tenant: TenantContext, emailInput: string): Promise<MemberResult<RemovedMember>> {
  const email = normalizeEmail(emailInput);
  const target = await env.AUTH_DB.prepare(
    `select m.id as memberId, m.userId as userId, m.role as role, u.email as email, u.name as name
     from member m join user u on u.id = m.userId
     where m.organizationId = ? and lower(u.email) = ?`,
  )
    .bind(tenant.orgId, email)
    .first<{ memberId: string; userId: string; role: string; email: string; name: string }>();
  if (!target) return fail(`No member with the email ${email} in your company.`);
  if (target.userId === tenant.userId) {
    return fail("You cannot remove yourself. Ask another admin to remove you.");
  }
  if (target.role === "admin") {
    const admins = await env.AUTH_DB.prepare("select count(*) as count from member where organizationId = ? and role = 'admin'")
      .bind(tenant.orgId)
      .first<{ count: number }>();
    if ((admins?.count ?? 0) <= 1) return fail("You cannot remove the last admin of the company.");
  }

  const { adapter } = await auth.$context;
  await adapter.delete({ model: "member", where: [{ field: "id", value: target.memberId }] });
  return { ok: true, value: { email: target.email, name: target.name, role: target.role } };
}

/**
 * Accepts an invitation for the signed-in browser user. The server sends no
 * email, so the only proof that the invitation was meant for this person is
 * the user's own email address: it must match the invitation and it must be
 * a verified one (emailVerified). Anyone can sign up with any address, so an
 * unverified match would let a stranger take someone else's invitation.
 */
export async function acceptInvitation(
  user: { id: string; email: string; emailVerified: boolean },
  invitationId: string,
): Promise<MemberResult<{ organizationId: string; organizationName: string }>> {
  const { adapter } = await auth.$context;
  const invitation = await adapter.findOne<{
    id: string;
    organizationId: string;
    email: string;
    role: string | null;
    status: string;
    expiresAt: string | number | Date;
  }>({ model: "invitation", where: [{ field: "id", value: invitationId }] });

  // One message for "no such invitation" and "not yours", so the page
  // cannot be used to find out which invitation IDs exist.
  const notFound = "This invitation was not found, or it was not sent to your email address.";
  if (!invitation) return fail(notFound);
  if (normalizeEmail(invitation.email) !== normalizeEmail(user.email)) return fail(notFound);
  if (!user.emailVerified) {
    return fail("Your email address is not verified, so this invitation cannot be accepted with this account.");
  }
  if (invitation.status !== "pending") return fail("This invitation has already been used or cancelled.");
  if (new Date(invitation.expiresAt).getTime() <= Date.now()) return fail("This invitation has expired. Ask an admin for a new one.");

  const organization = await env.AUTH_DB.prepare("select name from organization where id = ?")
    .bind(invitation.organizationId)
    .first<{ name: string }>();
  if (!organization) return fail(notFound);

  const alreadyMember = await env.AUTH_DB.prepare("select id from member where organizationId = ? and userId = ?")
    .bind(invitation.organizationId, user.id)
    .first();
  if (!alreadyMember) {
    await adapter.create({
      model: "member",
      data: {
        organizationId: invitation.organizationId,
        userId: user.id,
        role: invitation.role === "admin" ? "admin" : "member",
        createdAt: new Date(),
      },
    });
  }
  await adapter.update({
    model: "invitation",
    where: [{ field: "id", value: invitation.id }],
    update: { status: "accepted" },
  });
  return { ok: true, value: { organizationId: invitation.organizationId, organizationName: organization.name } };
}
