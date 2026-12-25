Live mcp URL: https://learn-mcp-step-08.hamza-mcp.workers.dev/mcp


### Step 08 notes: search by meaning with pgvector


Practice: 1 A, 2 D, 3 B, 4 C, 5 B, 6 A, 7 D, 8 B, 9 C, 10 D, 11 D, 12 C, 13 C, 14 A, 15 A (15/15)

Retrieval (bge-m3, `npm run eval:retrieval`): found in the top three 10/10, correct abstentions 2/2, threshold 0.53.

## The two companies

| | Alpha | Beta |
| --- | --- | --- |
| Server user | `ali@example.com` | `bilal@example.com` |
| Tier | shared database | dedicated (enterprise) database |
| Tested in | Claude | ChatGPT |

**How I set them up**

1. Signed up both users on the deployed server. Each sign-up creates its own company.
2. Added Beta's row to `tenants` (tier `dedicated`, binding `HYPERDRIVE_ENTERPRISE`).
3. Copied the sample data into both companies with `npm run db:seed-company`.
4. Loaded the policies and product descriptions with `npm run embed`: 3 documents, 15 passages and 8 product descriptions for each company.

**How I tested them**

Connected `/mcp` in Claude as Alpha and in ChatGPT as Beta, and asked both the same questions.

| Question | Alpha (Claude) | Beta (ChatGPT) |
| --- | --- | --- |
| Biggest discount for a new customer's first order | 15%, Discounts line 3 | 10%, Discounts line 3 |
| Paid holidays for staff | abstained: not covered | abstained: not covered |

The automated isolation tests also check that one company's search never returns the other company's passage.

## Reflection

- **What I learned:** search by meaning finds a rule even when my words differ from the document's, every answer should cite its document and line, and when nothing is close enough the tool should say so. The same question gave each company its own rule (15% for Alpha, 10% for Beta).
- **What was hard and how I got past it:** setting up the Neon branches and the connector role. A role made or changed in the wrong way could bypass row-level security, and I checked it with a SQL query (`rolbypassrls`), then recreated the branch from step-07.
- **What I will learn next on my own:** hybrid search on real product codes, and how the HNSW index behaves with thousands of passages.
