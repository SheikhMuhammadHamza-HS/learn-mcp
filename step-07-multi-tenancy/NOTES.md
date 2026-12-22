Live /mcp URL: https://learn-mcp-step-07.hamza-mcp.workers.dev/mcp.

# Step 07 notes

The design, the comparison of isolation models, the inventory of every place the server touches company data, the cross-tenant results and the deployed test are in [TENANCY.md](TENANCY.md). This file only adds what is not there.

- **Prompt 6 (optional per-company SSO) was skipped.** Because of that, an invitation can only be accepted by a signed-in user whose email is verified, and email and password sign-up never verifies an address. In the deployed test I set `emailVerified` by hand in the remote D1 for the invited user. This limit is written in TENANCY.md.
- **Setup the cross-tenant suite needs once:** `npm run db:seed-tenancy-fixture`, then `npm run db:migrate:all`, then `npm test`.
- **Screenshots** (`claude.png`, `chatgpt.png`) are saved in this folder.

## Reflection

- **What I learned:** the company is decided once per request from the verified token, membership and role are read again from the database on every call, and a tenant router sends a company to shared tables with row-level security or to its own Neon database, so no tool ever needs to know the tier.
- **What was hard and how I got past it:** I learned that the Neon owner role bypasses row-level security: a cleanup `DELETE` run in the console wiped every company's rows in both databases, and I only understood why after checking `rolbypassrls`. I rebuilt the demo data from the staging tables, rotated the owner password after a connection string was pasted in place of a company id, added a check so the seed script refuses anything that is not an id, and now always write `where org_id = ...` myself.
- **What I will learn next on my own:** per-company single sign-on (the part I skipped, which would also make invitations work with verified emails), closing a company by exporting and then deleting its data in its own tier, and caching the tier lookup in KV to remove the extra database trip on every request.
