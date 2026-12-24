import type { CallToolResult } from "@modelcontextprotocol/server";

// The tenant module: the one place that decides which company a request is
// for and what the caller may do there. See TENANCY.md rows 1, 6, 10 and 11.

/** shared: shared tables with row-level security. dedicated: the company's own database (step 7, prompt 4). */
export type Tier = "shared" | "dedicated";

/**
 * Who is calling, resolved once per request and passed to every tool,
 * resource and prompt handler. orgId and userId come from the verified
 * token; role comes from the membership table on this request, never from
 * the token. Membership decides which company's data a call may touch, and
 * role decides what the call may do there.
 */
export interface TenantContext {
  orgId: string;
  userId: string;
  role: string;
  tier: Tier;
  /** Name of the Hyperdrive binding for a dedicated company, else null. Only the router (src/db.ts) reads it. */
  databaseBinding: string | null;
}

/** Where a company's data lives, as recorded in the tenants table. */
export interface TenantRoute {
  tier: Tier;
  databaseBinding: string | null;
}

/** Carried by every queue message, Workflow run, task and event (steps 11 to 15). */
export interface TenantEnvelope {
  orgId: string;
  userId: string;
  requestId: string;
}

export type TenantResolution =
  | { ok: true; tenant: TenantContext }
  | { ok: false; status: 401 | 403; error: string; description: string };

/**
 * Turns verified token claims into a TenantContext, or says why not.
 * `sub` and `orgId` are the token's own claims (signature, issuer, audience
 * and expiry are already checked by requireMcpAuth). Membership and role are
 * read from the database now, so a removed member or a demoted admin loses
 * access on the very next call, even though their token is still valid.
 */
export async function resolveTenant(
  claims: { sub?: unknown; orgId?: unknown },
  authDb: D1Database,
  lookupRoute: (orgId: string) => Promise<TenantRoute>,
): Promise<TenantResolution> {
  const userId = typeof claims.sub === "string" && claims.sub.length > 0 ? claims.sub : undefined;
  const orgId = typeof claims.orgId === "string" && claims.orgId.length > 0 ? claims.orgId : undefined;
  if (!userId || !orgId) {
    // A token without our orgId claim cannot have come from this server's
    // own consent flow (see auth.ts's customAccessTokenClaims).
    return {
      ok: false,
      status: 401,
      error: "invalid_token",
      description: "Token is missing the company it was issued for.",
    };
  }
  const membership = await authDb
    .prepare("select role from member where userId = ? and organizationId = ?")
    .bind(userId, orgId)
    .first<{ role: string }>();
  if (!membership) {
    return {
      ok: false,
      status: 403,
      error: "invalid_token",
      description: "You are no longer a member of this company.",
    };
  }
  // Only a current member reaches the tenants lookup. If it throws, the
  // request fails; it never defaults to the shared tier.
  const route = await lookupRoute(orgId);
  return {
    ok: true,
    tenant: { orgId, userId, role: membership.role, tier: route.tier, databaseBinding: route.databaseBinding },
  };
}

/**
 * A 403-style tool error for anyone who is not an admin, or undefined when
 * the caller may go on. Use as: `const denied = requireAdmin(tenant, "name");
 * if (denied) return denied;`
 */
export function requireAdmin(tenant: TenantContext, toolName: string): CallToolResult | undefined {
  if (tenant.role === "admin") return undefined;
  return {
    isError: true,
    content: [
      {
        type: "text",
        text: `403 Forbidden: ${toolName} is admin-only. Your role is "${tenant.role}".`,
      },
    ],
  };
}

// An ID with a colon would let two different companies build the same name
// (org "a:user:b" versus org "a" and user "b"), so it is refused outright.
function safeId(label: string, value: string): string {
  if (value.length === 0 || value.includes(":")) {
    throw new Error(`Cannot build a tenant name from ${label} "${value}".`);
  }
  return value;
}

/**
 * A KV key (or cache key) that starts with the company: org:<orgId>:<parts>.
 * Always build keys with this, never by hand, so two companies can never
 * share an entry.
 */
export function tenantKey(tenant: Pick<TenantContext, "orgId">, ...parts: string[]): string {
  if (parts.length === 0 || parts.some((part) => part.length === 0)) {
    throw new Error("tenantKey needs at least one non-empty part.");
  }
  return ["org", safeId("orgId", tenant.orgId), ...parts].join(":");
}

/**
 * A Durable Object name from the verified company and user, never from tool
 * input: org:<orgId>:user:<userId> for per-user state, or org:<orgId> alone
 * for company-wide state (scope "org").
 */
export function tenantObjectName(
  tenant: Pick<TenantContext, "orgId" | "userId">,
  scope: "user" | "org" = "user",
): string {
  const org = `org:${safeId("orgId", tenant.orgId)}`;
  return scope === "org" ? org : `${org}:user:${safeId("userId", tenant.userId)}`;
}

/** The envelope to attach to a background message; requestId defaults to a fresh one. */
export function tenantEnvelope(
  tenant: Pick<TenantContext, "orgId" | "userId">,
  requestId: string = crypto.randomUUID(),
): TenantEnvelope {
  return { orgId: tenant.orgId, userId: tenant.userId, requestId };
}
