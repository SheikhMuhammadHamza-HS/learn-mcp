import { betterAuth } from "better-auth";
import { jwt, organization } from "better-auth/plugins";
import { mcp } from "@better-auth/mcp";
import { cimd } from "@better-auth/cimd";
import { env } from "cloudflare:workers";
import { safeFetchClientMetadataResource } from "./lib/cimd-fetch";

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

  plugins: [
    // `creatorRole: "admin"` makes whoever creates a company its admin.
    // Everyone else who joins later defaults to "member". This gives the
    // step's two roles without ever needing Better Auth's third built-in
    // role ("owner").
    organization({ creatorRole: "admin" }),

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

      // Stamps the company the user authorized as into the access token
      // itself, at the moment they connect — this is "the company they
      // chose when they connected" the step asks for, and it must come
      // from here, not be re-derived per request, so a later membership
      // change can't retroactively change which company an already-issued
      // token acts for. Every user has exactly one company today (their
      // personal one from the signup hook above), so there's no selection
      // UI yet; once a user can belong to more than one, this is where
      // that choice would be read from instead. The *role* is deliberately
      // left out of the token — src/index.ts looks that up fresh from the
      // membership table on every request, per AGENTS.md's multi-tenancy
      // rule that authority can change between token issuance and use.
      customAccessTokenClaims: async ({ user }) => {
        if (!user) return {};
        const membership = await env.AUTH_DB.prepare(
          "select organizationId from member where userId = ? order by createdAt asc limit 1",
        )
          .bind(user.id)
          .first<{ organizationId: string }>();
        return membership ? { orgId: membership.organizationId } : {};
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
