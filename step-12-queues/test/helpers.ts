import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { SkillsClient } from "@modelcontextprotocol/client/ext/skills";
import worker from "../src/index";

// @cloudflare/vitest-plugin gives each test file its own fresh, empty local
// D1 instance — it does not share the state `wrangler d1 migrations apply
// --local` wrote to .wrangler/state, and there is no `node:fs` inside the
// Workers test runtime to read migrations/0001_better_auth.sql at run time.
// This mirrors that file's contents so tests have the same tables; if the
// Better Auth schema ever changes, regenerate both the same way (see
// scripts/auth-schema.ts) and keep this copy in sync by hand.
const BETTER_AUTH_SCHEMA_SQL = `
create table "user" ("id" text not null primary key, "name" text not null, "email" text not null unique, "emailVerified" integer not null, "image" text, "createdAt" date not null, "updatedAt" date not null);
create table "session" ("id" text not null primary key, "expiresAt" date not null, "token" text not null unique, "createdAt" date not null, "updatedAt" date not null, "ipAddress" text, "userAgent" text, "userId" text not null references "user" ("id") on delete cascade, "activeOrganizationId" text);
create table "account" ("id" text not null primary key, "accountId" text not null, "providerId" text not null, "userId" text not null references "user" ("id") on delete cascade, "accessToken" text, "refreshToken" text, "idToken" text, "accessTokenExpiresAt" date, "refreshTokenExpiresAt" date, "scope" text, "password" text, "createdAt" date not null, "updatedAt" date not null);
create table "verification" ("id" text not null primary key, "identifier" text not null, "value" text not null, "expiresAt" date not null, "createdAt" date not null, "updatedAt" date not null);
create table "organization" ("id" text not null primary key, "name" text not null, "slug" text not null unique, "logo" text, "createdAt" date not null, "metadata" text);
create table "member" ("id" text not null primary key, "organizationId" text not null references "organization" ("id") on delete cascade, "userId" text not null references "user" ("id") on delete cascade, "role" text not null, "createdAt" date not null);
create table "invitation" ("id" text not null primary key, "organizationId" text not null references "organization" ("id") on delete cascade, "email" text not null, "role" text, "status" text not null, "expiresAt" date not null, "createdAt" date not null, "inviterId" text not null references "user" ("id") on delete cascade);
create table "jwks" ("id" text not null primary key, "publicKey" text not null, "privateKey" text not null, "createdAt" date not null, "expiresAt" date, "alg" text, "crv" text);
create table "oauthClient" ("id" text not null primary key, "clientId" text not null unique, "clientSecret" text, "clientDiscoveryId" text, "disabled" integer, "skipConsent" integer, "enableEndSession" integer, "subjectType" text, "scopes" text, "clientCredentialsScopes" text, "userId" text references "user" ("id") on delete cascade, "createdAt" date, "updatedAt" date, "name" text, "uri" text, "icon" text, "contacts" text, "tos" text, "policy" text, "softwareId" text, "softwareVersion" text, "softwareStatement" text, "redirectUris" text not null, "postLogoutRedirectUris" text, "backchannelLogoutUri" text, "backchannelLogoutSessionRequired" integer, "tokenEndpointAuthMethod" text, "applicationType" text, "jwks" text, "jwksUri" text, "grantTypes" text, "responseTypes" text, "requirePKCE" integer, "dpopBoundAccessTokens" integer, "referenceId" text, "metadata" text);
create table "oauthResource" ("id" text not null primary key, "identifier" text not null unique, "name" text not null, "accessTokenTtl" integer, "refreshTokenTtl" integer, "signingAlgorithm" text, "signingKeyId" text, "allowedScopes" text, "customClaims" text, "dpopBoundAccessTokensRequired" integer, "disabled" integer, "createdAt" date, "updatedAt" date, "policyVersion" integer, "metadata" text);
create table "oauthClientResource" ("id" text not null primary key, "clientId" text not null references "oauthClient" ("clientId") on delete cascade, "resourceId" text not null references "oauthResource" ("identifier") on delete cascade, "metadata" text, "createdAt" date);
create table "oauthRefreshToken" ("id" text not null primary key, "token" text not null unique, "clientId" text not null references "oauthClient" ("clientId") on delete cascade, "sessionId" text references "session" ("id") on delete set null, "userId" text not null references "user" ("id") on delete cascade, "referenceId" text, "authorizationCodeId" text, "resources" text, "requestedUserInfoClaims" text, "expiresAt" date not null, "createdAt" date not null, "revoked" date, "rotatedAt" date, "rotationReplayResponse" text, "rotationReplayExpiresAt" date, "authTime" date, "confirmation" text, "scopes" text not null);
create table "oauthAccessToken" ("id" text not null primary key, "token" text not null unique, "clientId" text not null references "oauthClient" ("clientId") on delete cascade, "sessionId" text references "session" ("id") on delete set null, "userId" text references "user" ("id") on delete cascade, "referenceId" text, "authorizationCodeId" text, "resources" text, "requestedUserInfoClaims" text, "refreshId" text references "oauthRefreshToken" ("id") on delete cascade, "expiresAt" date not null, "createdAt" date not null, "revoked" date, "confirmation" text, "scopes" text not null);
create table "oauthConsent" ("id" text not null primary key, "clientId" text not null references "oauthClient" ("clientId") on delete cascade, "userId" text references "user" ("id") on delete cascade, "referenceId" text, "resources" text, "requestedUserInfoClaims" text, "scopes" text not null, "createdAt" date not null, "updatedAt" date not null);
create table "oauthClientAssertion" ("id" text not null primary key, "expiresAt" date not null);
create index "session_userId_idx" on "session" ("userId");
create index "account_userId_idx" on "account" ("userId");
create index "verification_identifier_idx" on "verification" ("identifier");
create index "member_organizationId_idx" on "member" ("organizationId");
create index "member_userId_idx" on "member" ("userId");
create index "invitation_organizationId_idx" on "invitation" ("organizationId");
create index "invitation_email_idx" on "invitation" ("email");
create index "oauthClient_userId_idx" on "oauthClient" ("userId");
create index "oauthClientResource_clientId_idx" on "oauthClientResource" ("clientId");
create index "oauthClientResource_resourceId_idx" on "oauthClientResource" ("resourceId");
create index "oauthRefreshToken_clientId_idx" on "oauthRefreshToken" ("clientId");
create index "oauthRefreshToken_sessionId_idx" on "oauthRefreshToken" ("sessionId");
create index "oauthRefreshToken_userId_idx" on "oauthRefreshToken" ("userId");
create index "oauthRefreshToken_authorizationCodeId_idx" on "oauthRefreshToken" ("authorizationCodeId");
create index "oauthAccessToken_clientId_idx" on "oauthAccessToken" ("clientId");
create index "oauthAccessToken_sessionId_idx" on "oauthAccessToken" ("sessionId");
create index "oauthAccessToken_userId_idx" on "oauthAccessToken" ("userId");
create index "oauthAccessToken_authorizationCodeId_idx" on "oauthAccessToken" ("authorizationCodeId");
create index "oauthAccessToken_refreshId_idx" on "oauthAccessToken" ("refreshId");
create index "oauthConsent_clientId_idx" on "oauthConsent" ("clientId");
create index "oauthConsent_userId_idx" on "oauthConsent" ("userId");
create unique index "oauthClientResource_clientId_resourceId_uidx" on "oauthClientResource" ("clientId", "resourceId");
`;

let schemaReady: Promise<void> | undefined;

function ensureBetterAuthSchema(): Promise<void> {
  if (!schemaReady) {
    schemaReady = env.AUTH_DB.exec(BETTER_AUTH_SCHEMA_SQL).then(() => undefined);
  }
  return schemaReady;
}

export async function fetchFromWorker(request: Request): Promise<Response> {
  const ctx = createExecutionContext();
  const response = await worker.fetch(request, env, ctx);
  await waitOnExecutionContext(ctx);
  return response;
}

function base64url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function pkceChallenge(verifier: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  return base64url(new Uint8Array(digest));
}

function base64urlDecode(input: string): string {
  const padded = input.replace(/-/g, "+").replace(/_/g, "/");
  const pad = padded.length % 4 === 0 ? "" : "=".repeat(4 - (padded.length % 4));
  return atob(padded + pad);
}

// Reads the claims straight out of the real access token minted below,
// rather than asking the server for them separately — src/auth.ts's
// customAccessTokenClaims is what put sub/orgId there in the first place.
function decodeJwtPayload(token: string): Record<string, unknown> {
  const payload = token.split(".")[1];
  if (!payload) throw new Error("Not a JWT: missing payload segment.");
  return JSON.parse(base64urlDecode(payload)) as Record<string, unknown>;
}

export interface TestAccount {
  token: string;
  userId: string;
  orgId: string;
  email: string;
  /** The signed-in browser session, to connect again as another company. */
  sessionCookie: string;
}

/**
 * Drives the real sign-up + OAuth 2.1 authorization-code flow (client
 * registration, authorize, consent, token exchange) against our own Worker —
 * the same path Claude or ChatGPT actually takes to connect — so tests
 * exercise real token issuance rather than a test-only shortcut. Every call
 * signs up a brand-new user with their own personal company, so this is how
 * tests get a second, independent account to check tenant isolation against.
 */
export async function signUpTestUser(): Promise<{ email: string; sessionCookie: string }> {
  await ensureBetterAuthSchema();
  const email = `test-${crypto.randomUUID()}@example.com`;
  const password = "correct horse battery staple";
  // Better Auth's origin check (triggered on any POST that carries a
  // cookie) only trusts baseURL by default, so every auth request below
  // uses it as the host — not the arbitrary http://workers.test the plain
  // /mcp calls elsewhere use, which never send a cookie and so never hit
  // that check.
  const authBase = env.BETTER_AUTH_URL;

  // 1. Sign up a fresh user. This also fires the personal-company hook in
  // auth.ts, so the user lands in exactly one organization as admin.
  const signUpResponse = await fetchFromWorker(
    new Request(`${authBase}/api/auth/sign-up/email`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email, password, name: email }),
    }),
  );
  if (!signUpResponse.ok) {
    throw new Error(`Test sign-up failed: ${signUpResponse.status} ${await signUpResponse.text()}`);
  }
  const sessionCookie = signUpResponse.headers.get("set-cookie")?.split(";")[0];
  if (!sessionCookie) throw new Error("Test sign-up did not return a session cookie.");

  return { email, sessionCookie };
}

/**
 * Connects an already signed-up user the way Claude would: registers a
 * client, authorizes, consents and exchanges the code for an access token.
 * A user who belongs to more than one company is sent to /select-company
 * first; pickOrgId is the company they choose there.
 */
async function connectTestUser(
  sessionCookie: string,
  pickOrgId?: string,
): Promise<{ token: string; userId: string; orgId: string }> {
  const authBase = env.BETTER_AUTH_URL;

  // 2. Register a public OAuth client via RFC 7591 dynamic client
  // registration — the fallback the mcp() config also allows
  // (allowDynamicClientRegistration), rather than CIMD, since there's no
  // metadata document to host for a test client. DCR requires the caller to
  // already be signed in (or hold an authorized initial access token) —
  // Better Auth's own "Authentication required for client registration"
  // check — so the session cookie goes on this request too.
  // The IP literal, not the "localhost" name: Better Auth's redirect-URI
  // check only treats 127.0.0.1/::1 as loopback for a non-HTTPS redirect,
  // matching RFC 8252's recommendation for native/installed app clients.
  const redirectUri = "http://127.0.0.1:3000/callback";
  const registerResponse = await fetchFromWorker(
    new Request(`${authBase}/api/auth/oauth2/register`, {
      method: "POST",
      headers: { "content-type": "application/json", cookie: sessionCookie, origin: authBase },
      body: JSON.stringify({
        redirect_uris: [redirectUri],
        client_name: "Test MCP client",
        token_endpoint_auth_method: "none",
        grant_types: ["authorization_code"],
        response_types: ["code"],
        // "web" (the default) requires an HTTPS redirect URI even on a
        // loopback host; "native" gets RFC 8252's http://127.0.0.1
        // exception, same as a real installed MCP client would register as.
        application_type: "native",
      }),
    }),
  );
  if (!registerResponse.ok) {
    throw new Error(`Test client registration failed: ${registerResponse.status} ${await registerResponse.text()}`);
  }
  const { client_id: clientId } = (await registerResponse.json()) as { client_id: string };

  // 3. PKCE is required for a public client (token_endpoint_auth_method: "none").
  const codeVerifier = base64url(crypto.getRandomValues(new Uint8Array(32)));
  const codeChallenge = await pkceChallenge(codeVerifier);

  // 4. Start the authorization request as the signed-in user. A first-time
  // authorization always needs consent, so Better Auth redirects to
  // /consent with the original request signed into the query string.
  const authorizeUrl = new URL(`${authBase}/api/auth/oauth2/authorize`);
  authorizeUrl.searchParams.set("response_type", "code");
  authorizeUrl.searchParams.set("client_id", clientId);
  authorizeUrl.searchParams.set("redirect_uri", redirectUri);
  authorizeUrl.searchParams.set("code_challenge", codeChallenge);
  authorizeUrl.searchParams.set("code_challenge_method", "S256");
  authorizeUrl.searchParams.set("scope", "openid profile email");
  authorizeUrl.searchParams.set("resource", env.MCP_RESOURCE);
  authorizeUrl.searchParams.set("state", "test-state");
  const consentLocation = await followToConsent(authBase, authorizeUrl.toString(), sessionCookie, pickOrgId);

  // 5. Approve consent exactly as src/pages/consent.ts does, with the same
  // signed query string the authorize redirect carried.
  const consentQuery = new URL(consentLocation, authBase).search.slice(1);
  const consentResponse = await fetchFromWorker(
    new Request(`${authBase}/api/auth/oauth2/consent`, {
      method: "POST",
      headers: { "content-type": "application/json", cookie: sessionCookie, origin: authBase },
      body: JSON.stringify({ accept: true, oauth_query: consentQuery }),
    }),
  );
  if (!consentResponse.ok) {
    throw new Error(`Test consent failed: ${consentResponse.status} ${await consentResponse.text()}`);
  }
  const { url: redirectWithCode } = (await consentResponse.json()) as { url: string };
  const code = new URL(redirectWithCode).searchParams.get("code");
  if (!code) throw new Error("Consent response did not include an authorization code.");

  // 6. Exchange the code for a real access token — the same token a real
  // MCP client would attach as its Authorization: Bearer header.
  const tokenResponse = await fetchFromWorker(
    new Request(`${authBase}/api/auth/oauth2/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        redirect_uri: redirectUri,
        client_id: clientId,
        code_verifier: codeVerifier,
      }).toString(),
    }),
  );
  if (!tokenResponse.ok) {
    throw new Error(`Test token exchange failed: ${tokenResponse.status} ${await tokenResponse.text()}`);
  }
  const { access_token: accessToken } = (await tokenResponse.json()) as { access_token: string };
  const claims = decodeJwtPayload(accessToken);
  const userId = typeof claims.sub === "string" ? claims.sub : undefined;
  const orgId = typeof claims.orgId === "string" ? claims.orgId : undefined;
  if (!userId || !orgId) {
    throw new Error("Test access token is missing the sub or orgId claim.");
  }
  return { token: accessToken, userId, orgId };
}

/**
 * Follows the authorize redirects until the consent page. If Better Auth
 * sends the user to /select-company (they belong to several companies),
 * chooses pickOrgId there, exactly as src/pages/select-company.ts does.
 */
async function followToConsent(
  authBase: string,
  startUrl: string,
  sessionCookie: string,
  pickOrgId: string | undefined,
): Promise<string> {
  let next = startUrl;
  for (let hop = 0; hop < 6; hop++) {
    const response = await fetchFromWorker(new Request(next, { headers: { cookie: sessionCookie } }));
    const location = response.headers.get("location");
    if (response.status !== 302 || !location) {
      throw new Error(`Expected a redirect, got ${response.status}: ${await response.text()}`);
    }
    const target = new URL(location, authBase);
    if (target.pathname === "/consent") return location;
    if (target.pathname !== "/select-company") {
      next = target.toString();
      continue;
    }
    if (!pickOrgId) throw new Error("The user belongs to several companies; say which one to connect as.");
    const headers = { "content-type": "application/json", cookie: sessionCookie, origin: authBase };
    const setActive = await fetchFromWorker(
      new Request(`${authBase}/api/auth/organization/set-active`, {
        method: "POST",
        headers,
        body: JSON.stringify({ organizationId: pickOrgId }),
      }),
    );
    if (!setActive.ok) throw new Error(`Choosing the company failed: ${setActive.status} ${await setActive.text()}`);
    const proceed = await fetchFromWorker(
      new Request(`${authBase}/api/auth/oauth2/continue`, {
        method: "POST",
        headers,
        body: JSON.stringify({ postLogin: true, oauth_query: target.search.slice(1) }),
      }),
    );
    if (!proceed.ok) throw new Error(`Continuing after the company choice failed: ${proceed.status} ${await proceed.text()}`);
    const { url } = (await proceed.json()) as { url: string };
    if (new URL(url, authBase).pathname === "/consent") return url;
    next = new URL(url, authBase).toString();
  }
  throw new Error("Too many redirects before the consent page.");
}

async function createTestAccount(): Promise<TestAccount> {
  const { email, sessionCookie } = await signUpTestUser();
  const connected = await connectTestUser(sessionCookie);
  return { ...connected, email, sessionCookie };
}

/** Connects the same signed-in user again, this time as the given company (one they belong to). */
export async function connectAsCompany(account: TestAccount, orgId: string): Promise<TestAccount> {
  const connected = await connectTestUser(account.sessionCookie, orgId);
  return { ...account, ...connected };
}

// Cached per test file: each file gets a fresh isolate (and fresh D1), so
// one real user and token is reused for every call within it unless a test
// explicitly asks for a second, independent account.
let cachedAccount: Promise<TestAccount> | undefined;

function getCachedTestAccount(): Promise<TestAccount> {
  if (!cachedAccount) cachedAccount = createTestAccount();
  return cachedAccount;
}

/** The cached account's own user and company ID — e.g. to change its role
 * in the database mid-test, the way a real admin's removal or demotion
 * would, and check that the very next call sees it. */
export async function getCachedAccountIds(): Promise<{ userId: string; orgId: string }> {
  const { userId, orgId } = await getCachedTestAccount();
  return { userId, orgId };
}

/** A brand-new, independent signed-up account, for tests that need two
 * different companies (e.g. checking one company's sales data stays
 * invisible to another). Not cached — every call signs up someone new. */
export async function createSecondTestAccount(): Promise<TestAccount> {
  return createTestAccount();
}

/**
 * Opens one real MCP client against our Worker, with its "network" fetch
 * wired directly into worker.fetch — no socket, but otherwise the same
 * request each client (Claude, ChatGPT, the Inspector) actually sends,
 * bearer token included. Defaults to the cached account; pass `token` to
 * act as a different, specific account instead. `protocol` picks the
 * revision the client negotiates (the 2025 handshake unless asked).
 */
async function withClient<T>(use: (client: Client) => Promise<T>, token?: string, protocol: ClientProtocol = "2025-11-25"): Promise<T> {
  const authToken = token ?? (await getCachedTestAccount()).token;
  const transport = new StreamableHTTPClientTransport(
    new URL("http://workers.test/mcp"),
    {
      fetch: async (input, init) => {
        const headers = new Headers(init?.headers);
        headers.set("authorization", `Bearer ${authToken}`);
        const ctx = createExecutionContext();
        const response = await worker.fetch(new Request(input, { ...init, headers }), env, ctx);
        await waitOnExecutionContext(ctx);
        return response;
      },
    },
  );
  // The SDK client speaks the 2025 handshake unless told otherwise. Pinning
  // 2026-07-28 makes it negotiate with server/discover, like a current host.
  const client = new Client(
    { name: "test-client", version: "0.0.1" },
    protocol === "2026-07-28" ? { versionNegotiation: { mode: { pin: "2026-07-28" } } } : undefined,
  );
  await client.connect(transport);
  try {
    return await use(client);
  } finally {
    await client.close();
  }
}

export async function callTool(name: string, arguments_: Record<string, unknown>, token?: string) {
  return withClient((client) => client.callTool({ name, arguments: arguments_ }), token);
}

/** One raw POST to /mcp with this token, returning the HTTP response as is, so a test can check the status (e.g. 403 for a removed member), which the MCP client would turn into a thrown error. */
export async function rawMcpPost(token: string): Promise<Response> {
  return fetchFromWorker(
    new Request("http://workers.test/mcp", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    }),
  );
}

export async function listTools(token?: string) {
  return withClient((client) => client.listTools(), token);
}

export async function listResources(token?: string) {
  return withClient((client) => client.listResources(), token);
}

export async function listPrompts(token?: string) {
  return withClient((client) => client.listPrompts(), token);
}

export async function readResource(uri: string, token?: string) {
  return withClient((client) => client.readResource({ uri }), token);
}

/** Which protocol revision the test client negotiates. */
export type ClientProtocol = "2025-11-25" | "2026-07-28";

/**
 * Runs `use` with the SDK's host-side skills client, which lists, gets and
 * reads a server's skills and checks every file's size and digest against
 * the entry, as a real host does before it loads a skill. Defaults to the
 * 2026-07-28 protocol, the one whose results carry ttlMs and cacheScope.
 */
export async function withSkills<T>(
  use: (skills: SkillsClient) => Promise<T>,
  token?: string,
  protocol: ClientProtocol = "2026-07-28",
): Promise<T> {
  return withClient((client) => use(new SkillsClient(client)), token, protocol);
}

export async function getPrompt(name: string, arguments_?: Record<string, string>, token?: string) {
  return withClient((client) => client.getPrompt({ name, arguments: arguments_ }), token);
}
