Live /mcp URL: https://learn-mcp-step-04.hamza-mcp.workers.dev/mcp

# Step 04: Adding Authorization with Better Auth and D1 — notes

## What I built

- `step-03`'s notes server, copied into its own step (`learn-mcp-step-04`, own KV namespace `learn-mcp-step-04-notes`, own D1 database `learn-mcp-step-04-auth`), now behind OAuth.
- **Better Auth** is the OAuth server, running inside the same Worker, with D1 as its database. Plugins: `organization` (companies, members, roles), `jwt`, `mcp()` from `@better-auth/mcp` (it is the OAuth server, so no `oauthProvider()`), and `cimd()` from `@better-auth/cimd` for Client ID Metadata Documents. Dynamic Client Registration stays on only as the fallback the spec still allows.
- Every new user gets a personal company on first sign-in and is its `admin`.
- `/mcp` returns `401` with a `WWW-Authenticate` header that points to the protected-resource metadata when there is no valid token. The tools read `userId`, `orgId` (from the verified token, never from a tool argument) and `role` (looked up in the `member` table on every request).
- Notes are stored under `org:<orgId>:user:<userId>:note:<noteId>`, and every note tool and the `note://{id}` resource only reads that prefix.
- A new `list_company_members` tool is admin-only and returns a 403-style error to a member.

## Testing in Claude and ChatGPT

Screenshots: `claude.png`, `chatgpt.png`.

- Both clients sign in through `/sign-in`, then the consent page, then connect.
- I tested with two different accounts. Each account sees only its own notes, and the other account's note ID returns "not found".
- I checked the stored data directly: the remote D1 `member` table has two users in two different companies, and the KV keys for the two accounts start with different `org:<orgId>:user:<userId>:` prefixes.
- My first two-account test was misleading: both clients were signed in as the same account, because the browser's sign-in session was reused, so both lists showed the same four notes. The KV keys showed they all belonged to one user, so it was not a leak. Using a second, separate account fixed the test.
- ChatGPT once listed my notes without the note I had just created. KV lists can lag a short time behind a write, so this is expected.

## Tenant isolation decision

The company and user in the note key come from the verified token, and the role is re-read from the database on every request. The model never sends an `orgId`, so it cannot ask for another company's notes.

I chose to take the company from the verified token and never from a tool argument. If a tool took an `orgId` from the model, a wrong or tricked model could ask for another company's notes, because the model's arguments are untrusted input. So the server decides the company when the user connects, puts it in the token, and every tool reads it from there. I proved it with two accounts: each account's KV keys start with a different `org:<orgId>:user:<userId>:` prefix, so one user's note ID simply isn't found under another user's prefix. The role works the same way: it is looked up in the `member` table on every request, not stored in the token, so a removed or demoted user loses access on the next call. A test demotes a member in the database and the same token gets a 403 on its next call.

## Local testing notes

- MCP Inspector fails to connect locally with "Dynamic Client Registration rejected (HTTP 401)": it registers itself with Dynamic Client Registration, and my server requires a signed-in session for that. Claude and ChatGPT use CIMD, so they are not affected. I tested them on the deployed server instead.
- Opening `/sign-in` directly (with no OAuth request) used to end in a "client_id is required" error after signing in. It now shows "You're signed in" instead.

Practice: 1 B, 2 C, 3 D, 4 A, 5 B, 6 C, 7 A, 8 D, 9 C, 10 A, 11 B, 12 D, 13 C, 14 B, 15 A

Project defence video: TODO (add the link)

## Reflection

- **What I learned:** Signing in becomes a token: the server answers 401 and points to its metadata, the client signs the user in and sends the token on every call, and the tools then know who is calling. The company and the user must come from the verified token, never from a tool argument, because the model's arguments can't be trusted, and the role has to be re-read from the database on every request so a demotion takes effect at once. I also learned that Claude and ChatGPT identify themselves with a Client ID Metadata Document, while older clients such as MCP Inspector still use Dynamic Client Registration.
- **What was hard and how I got past it:** Two things. MCP Inspector failed with "Dynamic Client Registration rejected (HTTP 401)", and I worked out that my server requires a session for registration, which is the safer setting and doesn't affect Claude or ChatGPT, so I tested on the deployed server instead of weakening the config. My first two-account test also looked like a leak, because both clients showed the same four notes. I checked the D1 `member` table and the KV keys, saw that all four notes had one user's prefix, and realised both clients were signed in as the same account through the reused browser session. A second, separate account then proved the isolation.
- **What I will learn next on my own:** How the business data in step 5 (Neon) will be kept apart per company with row-level security, and how Enterprise-Managed Authorization differs from SSO, so a client's IT team can decide once which employees may use the server.

## Run it

`npm install`, `npm run dev`, `npm test`, `npm run typecheck`. The local server needs a `.dev.vars` made from `.dev.vars.example` and the D1 migration applied with `npx wrangler d1 migrations apply learn-mcp-step-04-auth --local`. Deployed with `npm run deploy` to the URL on the first line.
