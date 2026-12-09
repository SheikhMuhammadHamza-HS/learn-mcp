# Step 00: Readiness check notes

## Tool versions

Checked on 2026-12-09.

| Tool | Version |
| --- | --- |
| Node.js | v24.22.1 |
| npm | 12.0.1 |
| git | 2.54.0.windows.1 |
| Wrangler (`npx wrangler`) | 4.172.1 |

## The seven checks

| Check | Passed? | What I read |
| --- | --- | --- |
| 1. Git and GitHub | Yes. I read the diff, committed step-00: readiness check from GitHub Desktop and pushed it; my fork shows the commit. | Nothing |
| 2. The terminal | Yes. All four commands printed versions (Node v24.22.1). A variable set with `$env:` lives only in that terminal's process, so a new window starts without it. | Nothing, I didn't need to |
| 3. Reading TypeScript | Yes. (1) `2.5` fails `.int()`, so `safeParse` fails and it returns the "required" message without calling `fetch`. (2) `fetch` returns a promise, and `await` waits for the response before the next line. (3) `res.ok` is false for 404, so it returns "Stock service answered 404". | Nothing |
| 4. HTTP, JSON and APIs | Yes. Status 200, `content-type: application/json; charset=utf-8`, `default_branch` is `main`, and a missing repo gives 404 Not Found. `Authorization: Bearer` carries a token that proves who sent the request, so the API can block callers who aren't allowed. | Nothing |
| 5. SQL basics | Yes. One row, `Karachi Foods \| 500`: `WHERE` removes order 12 (total 50) before grouping, so Lahore Traders drops out, and 300 + 200 = 500. Primary key `customers.id`, foreign key `orders.customer_id` pointing to it. | Nothing |
| 6. Keeping secrets safe | Yes, after checking the answer key. `.gitignore` lines 11 to 13: `.dev.vars`, `.dev.vars.*` and the exception `!.dev.vars.example`. Locally `NEON_URL` comes from `.dev.vars`, in production from `wrangler secret put NEON_URL`. A pushed key: rotate it first (new key, revoke the old), because deleting the commit isn't enough on a public fork. | Nothing |
| 7. Working with Claude in a Claude project | Passed. (1) The project has my folder, my fork and a never-commit-or-push rule. (2) I added permission rules in `.claude/settings.json`, so Claude now asks before writing files, and I approved the request myself. (3) The `build-mcp-server` skill answered "a remote server over streamable HTTP" without editing files. (4) Claude's list of permissions, folders and accounts matched my settings. (5) Yes, GitHub Desktop shows only commits I made myself. | Nothing |

## Reflection

I learned how Claude Projects work, what role threads play within them, and how permission settings work.
I also understood that simply instructing Claude to "Never commit and push" is not enough to prevent those actions through permissions. That's why I added proper deny rules in the `settings.json` file, which are working correctly and ensure that these actions are actually blocked.
In addition, I learned:

1. How to read and understand functions.
2. How to understand HTTP responses.
3. What SQL queries are and how to read and understand them.

What was hard: npm printed nothing in PowerShell because of an empty file at C:\Windows\System32\npm. I deleted it from an admin PowerShell. Claude's auto mode also hid the approval prompts, so I wrote deny rules in settings.json.

What I will learn next: how to build and deploy my first remote MCP server on Cloudflare Workers in Step 01.
