import { betterAuth } from "better-auth";
import { jwt, organization } from "better-auth/plugins";
import { mcp } from "@better-auth/mcp";
import { cimd } from "@better-auth/cimd";
import { env } from "cloudflare:workers";
import { safeFetchClientMetadataResource } from "./lib/cimd-fetch";

// Which company a connection speaks for. The user picks it at sign-in
// (src/pages/select-company.ts) when they belong to more than one; it is
// then stamped into the token and never changes for that token's life.
async function isMemberOf(userId: string, organizationId: string): Promise<boolean> {
  const row = await env.AUTH_DB.prepare("select id from member where userId = ? and organizationId = ?")
    .bind(userId, organizationId)
    .first();
  return row !== null;
}

async function countCompanies(userId: string): Promise<number> {
  const row = await env.AUTH_DB.prepare("select count(*) as count from member where userId = ?")
    .bind(userId)
    .first<{ count: number }>();
  return row?.count ?? 0;
}

// The chosen company if the user really belongs to it, else their oldest
// company (the personal one every user gets at sign-up).
async function chooseCompany(userId: string, preferred: unknown): Promise<string | undefined> {
  if (typeof preferred === "string" && preferred.length > 0 && (await isMemberOf(userId, preferred))) {
    return preferred;
  }
  const oldest = await env.AUTH_DB.prepare(
    "select organizationId from member where userId = ? order by createdAt asc limit 1",
  )
    .bind(userId)
    .first<{ organizationId: string }>();
  return oldest?.organizationId;
}

export const auth = betterAuth({
  // D1's binding passed straight through: Better Auth detects it and wraps
  // it with its own bundled Kysely adapter, so no Kysely/Drizzle wiring of
  // our own is needed.
  database: env.AUTH_DB,
  baseURL: env.BETTER_AUTH_URL,
  secret: env.BETTER_AUTH_SECRET,

  // The only sign-in method for this step: no external email or social
  // provider to configure. SSO (a client company's own identity provider)
  // is the separate, optional step-9 prompt later.
  emailAndPassword: { enabled: true },

  // Our own /accept-invitation route (src/members.ts) is the only way to join
  // a company. The organization plugin's built-in invitation endpoints are
  // closed: they would be a second way in that skips our checks, and sign-up
  // never proves an email address, so a stranger could sign up with an
  // invited address and accept someone else's invitation through them.
  // Server-side auth.api calls are not affected; this only blocks HTTP.
  disabledPaths: [
    "/organization/accept-invitation",
    "/organization/reject-invitation",
    "/organization/get-invitation",
    "/organization/list-user-invitations",
  ],

  plugins: [
    // `creatorRole: "admin"` makes whoever creates a company its admin.
    // Everyone else who joins later defaults to "member". This gives the
    // step's two roles without ever needing Better Auth's third built-in
    // role ("owner"). requireEmailVerificationOnInvitation is a second lock
    // behind disabledPaths above: if one of those endpoints is ever opened
    // again, an unverified account still cannot accept an invitation.
    organization({ creatorRole: "admin", requireEmailVerificationOnInvitation: true }),

    // Required by mcp(): it signs session JWTs that resource servers (our
    // own /mcp) verify against /jwks. disableSettingJwtHeader is
    // recommended whenever an OAuth provider plugin like mcp() is present,
    // so session payloads aren't also signed and attached as a header.
    jwt({ disableSettingJwtHeader: true }),

    // The OAuth 2.1 authorization server. loginPage/consentPage are the
    // hand-written pages in src/pages/ that Better Auth redirects an
    // unauthenticated or not-yet-consented browser to; `resource` is this
    // server's own /mcp URL, read from an env var so it's correct in both
    // `wrangler dev` and the deployed Worker.
    //
    // allowDynamicClientRegistration stays on only as the fallback the MCP
    // spec still allows for clients that haven't moved to CIMD yet — see
    // the README's prompt 4 instruction. CIMD (below) is what Claude and
    // ChatGPT actually use today.
    mcp({
      loginPage: "/sign-in",
      consentPage: "/consent",
      resource: env.MCP_RESOURCE,
      allowDynamicClientRegistration: true,

      // After sign-in and before consent, a user who belongs to more than one
      // company is sent to /select-company to choose which one this
      // connection will speak for. Everyone else goes straight on.
      postLogin: {
        page: "/select-company",
        shouldRedirect: async ({ user, session, isContinuation }) => {
          if ((await countCompanies(user.id)) <= 1) return false;
          if (!isContinuation) return true;
          // The client chooses to send the continue request, so it proves
          // nothing: only a company the user belongs to counts as chosen.
          const active = session.activeOrganizationId;
          return !(typeof active === "string" && (await isMemberOf(user.id, active)));
        },
        // The chosen company travels with the consent as its reference ID,
        // and comes back as referenceId in customAccessTokenClaims below.
        consentReferenceId: async ({ user, session }) => chooseCompany(user.id, session.activeOrganizationId),
      },

      // Stamps the company the user authorized as into the access token
      // itself, at the moment they connect, and a token speaks for that one
      // company for its whole life. The company is re-checked against
      // membership here, and src/tenant.ts re-checks it on every request.
      // The *role* is deliberately left out of the token: src/index.ts looks
      // it up fresh from the membership table on every request, per
      // AGENTS.md's multi-tenancy rule.
      customAccessTokenClaims: async ({ user, referenceId }) => {
        if (!user) return {};
        const orgId = await chooseCompany(user.id, referenceId);
        return orgId ? { orgId } : {};
      },
    }),

    // Client ID Metadata Documents: lets Claude/ChatGPT identify themselves
    // by an HTTPS URL instead of registering a client record up front.
    cimd({
      fetchClientMetadataResource: safeFetchClientMetadataResource,
      metadataProfile: "mcp-2026-07-28",
    }),
  ],

  databaseHooks: {
    user: {
      create: {
        // Every new user gets a personal company with no explicit "create
        // organization" step. Calling auth.api.createOrganization with no
        // `headers`/`request` and an explicit `userId` is Better Auth's
        // documented server-side ("system action") calling convention —
        // see crud-org.ts: a call with no session and a body.userId is
        // trusted as coming from the server itself, not from the browser.
        after: async (user) => {
          await auth.api.createOrganization({
            body: {
              name: `${user.email}'s company`,
              // user.id is already unique, so a slug built from it can't
              // collide with another user's personal company.
              slug: `org-${user.id}`,
              userId: user.id,
            },
          });
        },
      },
    },
  },
});
