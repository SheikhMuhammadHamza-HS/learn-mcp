import { env } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { forTenant } from "../src/db";
import { acceptInvitation } from "../src/members";
import { MAX_DOCUMENT_CHARACTERS } from "../src/policies";
import type { TenantContext } from "../src/tenant";
import { callTool, connectAsCompany, createSecondTestAccount, type TestAccount } from "./helpers";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 120_000 });

const RETURNS_V1 = [
  "# Returns",
  "",
  "1. Unopened items can be returned within 30 days for a full refund.",
  "2. Opened items can be returned within 14 days for store credit only.",
  "Rules end here; this line is a note, not a rule.",
].join("\n");

const RETURNS_V2 = ["# Returns (2027)", "", "1. Unopened items can be returned within 10 days for a full refund."].join("\n");

let admin: TestAccount;
let member: TestAccount;
let ctx: TenantContext;

async function storedPassages(): Promise<{ line: number; content: string; embedding_model: string }[]> {
  return forTenant(ctx, async (client) => {
    const { rows } = await client.query<{ line: number; content: string; embedding_model: string }>(
      "select line, content, embedding_model from policy_passages where org_id = $1 and document_id = 'returns' order by line",
      [ctx.orgId],
    );
    return rows;
  });
}

beforeAll(async () => {
  admin = await createSecondTestAccount();
  ctx = { orgId: admin.orgId, userId: admin.userId, role: "admin", tier: "shared", databaseBinding: null };

  // A second user joins the admin's company as a plain member, through a real invitation.
  const other = await createSecondTestAccount();
  const invited = await callTool("invite_member", { email: other.email, role: "member" }, admin.token);
  expect(invited.isError).toBeFalsy();
  const { invitationId } = invited.structuredContent as { invitationId: string };
  await env.AUTH_DB.prepare("update user set emailVerified = 1 where id = ?").bind(other.userId).run();
  const accepted = await acceptInvitation({ id: other.userId, email: other.email, emailVerified: true }, invitationId);
  expect(accepted.ok).toBe(true);
  member = await connectAsCompany(other, admin.orgId);
});

afterAll(async () => {
  if (!ctx) return;
  await forTenant(ctx, (client) => client.query("delete from policy_documents where org_id = $1", [ctx.orgId]));
});

describe("add_policy_document", () => {
  it("is admin-only: a member gets a clear 403 and nothing is stored", async () => {
    const result = await callTool("add_policy_document", { documentId: "returns", content: RETURNS_V1 }, member.token);
    expect(result.isError).toBe(true);
    expect((result.content as Array<{ text: string }>)[0].text).toMatch(/403 Forbidden: add_policy_document is admin-only/);
    expect(await storedPassages()).toEqual([]);
  });

  it("stores one passage per numbered rule, at its line, and search can cite it", async () => {
    const result = await callTool("add_policy_document", { documentId: "returns", content: RETURNS_V1 }, admin.token);
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toEqual({ documentId: "returns", title: "Returns", passages: 2, replaced: false });

    const passages = await storedPassages();
    expect(passages.map((p) => p.line)).toEqual([3, 4]);
    expect(passages.every((p) => p.embedding_model === "test-lexicon-v1")).toBe(true);

    const search = await callTool("search_sales_policy", { question: "Can opened items be returned?" }, admin.token);
    const hits = (search.structuredContent as { passages: Array<{ title: string; line: number }> }).passages;
    expect(hits[0]).toMatchObject({ title: "Returns", line: 4 });
  });

  it("replaces the previous version: the old rules are gone, the new ones are there", async () => {
    const result = await callTool("add_policy_document", { documentId: "returns", content: RETURNS_V2 }, admin.token);
    expect(result.structuredContent).toMatchObject({ title: "Returns (2027)", passages: 1, replaced: true });
    const passages = await storedPassages();
    expect(passages.map((p) => p.content)).toEqual(["Unopened items can be returned within 10 days for a full refund."]);
  });

  it("refuses a document that is too large, with a clear error, and keeps the current version", async () => {
    const tooBig = `# Big\n1. ${"x".repeat(MAX_DOCUMENT_CHARACTERS)}`;
    const result = await callTool("add_policy_document", { documentId: "returns", content: tooBig }, admin.token);
    expect(result.isError).toBe(true);
    expect((result.content as Array<{ text: string }>)[0].text).toMatch(/not saved: .*limit is 8000/);
    expect((await storedPassages()).map((p) => p.line)).toEqual([3]);
  });

  it("refuses a document with no numbered rules, and keeps the current version", async () => {
    const result = await callTool("add_policy_document", { documentId: "returns", content: "# Returns\n\nJust prose." }, admin.token);
    expect(result.isError).toBe(true);
    expect((result.content as Array<{ text: string }>)[0].text).toMatch(/no numbered rules/);
    expect((await storedPassages()).length).toBe(1);
  });

  it("refuses a documentId that is not a short lowercase slug", async () => {
    const result = await callTool("add_policy_document", { documentId: "Returns Policy!", content: RETURNS_V1 }, admin.token);
    expect(result.isError).toBe(true);
  });
});
