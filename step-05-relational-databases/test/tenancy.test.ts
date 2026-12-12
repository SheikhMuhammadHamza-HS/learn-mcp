import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { callTool, createSecondTestAccount, getCachedAccountIds } from "./helpers";

describe("business tools are scoped per company", () => {
  it("a newly signed-up company sees none of another company's sales data", async () => {
    // The cached test account is a brand-new company with no sales rows of
    // its own — org_id scoping (not a permission check) means this must
    // come back empty, never the demo company's (or anyone else's) data.
    const result = await callTool("answer_business_question", { question: "monthly_revenue" });

    expect(result.isError).toBeFalsy();
    const { rows } = result.structuredContent as { rows: unknown[] };
    expect(rows).toEqual([]);
  });

  it("two different companies' describe_schema row counts are independent", async () => {
    const otherUser = await createSecondTestAccount();
    const resultA = await callTool("describe_schema", {});
    const resultB = await callTool("describe_schema", {}, otherUser.token);

    const tablesA = (resultA.structuredContent as { tables: Array<{ rowCount: number }> }).tables;
    const tablesB = (resultB.structuredContent as { tables: Array<{ rowCount: number }> }).tables;

    for (const table of tablesA) expect(table.rowCount).toBe(0);
    for (const table of tablesB) expect(table.rowCount).toBe(0);
  });
});

describe("list_company_members", () => {
  it("lets a company admin see every member", async () => {
    const result = await callTool("list_company_members", {});

    expect(result.isError).toBeFalsy();
    const members = (result.structuredContent as { members: Array<{ role: string }> }).members;
    expect(members.length).toBeGreaterThan(0);
    expect(members.some((member) => member.role === "admin")).toBe(true);
  });

  it("returns a clear 403-style error for a member, not a partial list", async () => {
    const { userId, orgId } = await getCachedAccountIds();

    // Demotes the cached account's own company role, the same change a real
    // admin removal/demotion would make — role is looked up fresh from the
    // database on every request (never cached in the token), so this takes
    // effect on the very next call with no new token needed.
    await env.AUTH_DB.prepare("update member set role = 'member' where userId = ? and organizationId = ?")
      .bind(userId, orgId)
      .run();

    const result = await callTool("list_company_members", {});

    expect(result.isError).toBe(true);
    expect(result.structuredContent).toBeUndefined();
    const text = (result.content as Array<{ text: string }>)[0].text;
    expect(text).toContain("403");
    expect(text.toLowerCase()).toContain("admin");
  });
});
