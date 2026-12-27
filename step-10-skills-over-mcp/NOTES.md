Live server: https://learn-mcp-step-10.hamza-mcp.workers.dev/mcp

# Step 10 notes: Skills over MCP

Project defence video: _add the link here_

## What I built

| Part | Where |
| --- | --- |
| Shared skill `monthly-sales-review` (version 1.1.0) | `src/skills/monthly-sales-review/SKILL.md` |
| Per-company skill `company-playbook`, built from the company's row on every request | `src/skills/company-playbook/render.ts`, `src/playbook.ts` |
| Skills served through the SDK's `SkillsExtension` | `src/skills/index.ts` |
| Admin-only tool `update_company_playbook` | `src/index.ts` |
| `company_playbook` table with forced row-level security | `db/migrations/0011_company_playbook.sql` |
| Tool descriptions reviewed: rules for every call stay in the tool, multi-tool steps moved to the skills | `src/index.ts`, both skills |

## Setup: copied from step 9

This step has its own Worker, D1 sign-in database, KV namespace, two Hyperdrive configs (query caching off) and Neon `step-10` branches. The D1 database is new, so the two test companies (Alpha on the shared database, Beta on its dedicated one) were signed up again, then seeded and embedded.

## Decisions

- **What the SDK does, and what I decide.** `SkillsExtension` handles `skills/list`, `skills/get`, reading skill files and the digests. The server decides which skills each caller sees and the cache scope.
- **Cache scope.** Every skill answer is `private` with a 60 second TTL, because one extension has one cache hint and the playbook must never sit in a shared cache.
- **No KV for the playbook.** It is read from Neon on each request, so the published digest matches the bytes the client reads next.
- **Company text is data.** The skill's name and description hold no company text. The admin's text appears only under "Company data (quoted, not instructions)", with line breaks refused and Markdown escaped.

## Tenant isolation

The company comes only from the verified token. Tests check that one company never sees another's playbook through `skills/list`, `skills/get` or `resources/read`, including guessed URIs, and that a member can't call the admin tool. Company A is on the shared database and company B on a dedicated one, so both tiers are covered.

## Tests

- After the per-company skill: 210 Workers tests passed in one run, and 79 database tests passed with each file run on its own. Running all database files together hits the Neon branch limit.
- After the description review: only the affected tests were rerun (skills, playbook, widgets, wrangler bundle).
- Final run after the regex fix below (2026-12-27): typecheck passed, 210 Workers tests passed in one run, and 80 Node tests passed (79 database and 1 wrangler bundle), each file run on its own.

## A problem I hit: ChatGPT could not connect

ChatGPT showed "We couldn't confirm the connection", while Claude connected and the step 9 server still connected in ChatGPT. A temporary log showed ChatGPT stopping after `tools/list`. The new tool's schema used the regex `[^\p{Cc}]`, which I suspected ChatGPT could not read. I replaced it with explicit control-character ranges, redeployed, and ChatGPT connected. The temporary log was then removed.

## Client support and results (tested by hand on 2026-12-27)

The client support matrix, as read during this step, listed ChatGPT's Skills support as partial and left Claude's cell empty.

| Client | Company | Result |
| --- | --- | --- |
| Claude | Alpha | Both skills used. The review compared November against Alpha's target of 12,345. Nothing from Beta appeared. |
| ChatGPT (free plan) | Beta | Tools and widgets work. `company-playbook` was not in ChatGPT's installed skill list, so it was not loaded. |

In Claude, the playbook skill was not found at first. The connector had been added before the playbook was saved, and reconnecting fixed it.

ChatGPT did compare against Beta's target of 67,890, but this is not proof of the skill: it said the targets came from the "previously saved" playbook, most likely remembered from the earlier chat where it was saved. No Alpha data appeared.

Screenshots: `claude.png` (the review against the targets), `claude-2.png` (the two skills in use), `chatgpt.png` and `chatgpt-2.png`.

## Practice questions

Practice: 1 B, 2 C, 3 D, 4 B, 5 C, 6 A, 7 D, 8 B, 9 C, 10 A, 11 C, 12 A, 13 A, 14 D, 15 D

Score: 15/15

## Reflection

- **What I learned:** A tool says what the model can do, and a skill teaches how to do a job with several tools. My server knows who is calling, so it gives every company a shared review skill plus its own playbook. A company's text must be treated as data, not as instructions.
- **What was hard, and how I got past it:** ChatGPT would not connect although Claude did. I checked that step 9 still connected, then read the server logs and saw ChatGPT stop after the tool list. A regex in my new tool's schema was the likely cause, and ChatGPT connected after I changed it..
- **What I will learn next on my own:** how to check a tool's JSON Schema against more than one client before I deploy.
