import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { SKILL_URIS } from "../src/skills";
import { callTool, createSecondTestAccount, readResource, withSkills, type TestAccount } from "./helpers";

// The company-playbook skill through the MCP server, against the real
// company_playbook table (migration 0011): who may change it, who sees it,
// and that its digest follows its content.

const PLAYBOOK_URI = SKILL_URIS["company-playbook"];

function text(result: { content: unknown }): string {
  return (result.content as Array<{ text: string }>)[0].text;
}

/** Turns an admin into a plain member. The role is read from D1 on every request, so it applies at once. */
async function demote(account: TestAccount): Promise<void> {
  await env.AUTH_DB.prepare("update member set role = 'member' where userId = ? and organizationId = ?")
    .bind(account.userId, account.orgId)
    .run();
}

async function listedUris(token: string): Promise<string[]> {
  return (await withSkills((skills) => skills.list(), token)).skills.map((s) => s.uri);
}

describe("update_company_playbook", () => {
  it("a member can't call it: 403, and no playbook appears", async () => {
    const account = await createSecondTestAccount();
    await demote(account);
    const denied = await callTool("update_company_playbook", { salesTargets: ["Member wrote this"] }, account.token);
    expect(denied.isError).toBe(true);
    expect(text(denied)).toContain("403");
    expect(await listedUris(account.token)).not.toContain(PLAYBOOK_URI);
  });

  it("refuses an empty update and values past the limits, and stores nothing", async () => {
    const admin = await createSecondTestAccount();
    for (const bad of [
      {},
      { salesTargets: Array.from({ length: 6 }, () => "t") },
      { productTerms: ["p".repeat(201)] },
      { signOffSteps: ["two\nlines"] },
      { monthlyRevenueTarget: -5 },
    ]) {
      const result = await callTool("update_company_playbook", bad, admin.token);
      expect(result.isError, JSON.stringify(bad)).toBe(true);
    }
    expect(await listedUris(admin.token)).not.toContain(PLAYBOOK_URI);
  });

  it("an admin's save changes only what is sent and returns the whole playbook", async () => {
    const admin = await createSecondTestAccount();
    const first = await callTool(
      "update_company_playbook",
      { monthlyRevenueTarget: 1200, salesTargets: ["Target one"], signOffSteps: ["Step one"] },
      admin.token,
    );
    expect(first.isError).toBeFalsy();
    const second = await callTool("update_company_playbook", { productTerms: ["Term one"] }, admin.token);
    expect(second.structuredContent).toEqual({
      playbook: { monthlyRevenueTarget: 1200, salesTargets: ["Target one"], productTerms: ["Term one"], signOffSteps: ["Step one"] },
    });
    const cleared = await callTool("update_company_playbook", { monthlyRevenueTarget: null }, admin.token);
    expect((cleared.structuredContent as { playbook: { monthlyRevenueTarget: unknown } }).playbook.monthlyRevenueTarget).toBeNull();
  });
});

describe("the company-playbook skill", () => {
  it("is not served to a company without a playbook", async () => {
    const account = await createSecondTestAccount();
    expect(await listedUris(account.token)).not.toContain(PLAYBOOK_URI);
    await expect(withSkills((skills) => skills.get(PLAYBOOK_URI), account.token)).rejects.toThrow();
    await expect(readResource(PLAYBOOK_URI, account.token)).rejects.toThrow();
  });

  it("a member sees the company's playbook too, privately cached and verified", async () => {
    const admin = await createSecondTestAccount();
    await callTool("update_company_playbook", { salesTargets: ["Shared with members"] }, admin.token);
    const listing = await withSkills((skills) => skills.list(), admin.token);
    expect(listing.cacheScope).toBe("private");
    const entry = listing.skills.find((s) => s.uri === PLAYBOOK_URI);
    expect(entry).toBeDefined();
    const file = await withSkills((skills) => skills.read(entry!), admin.token);
    expect(file.verified).toBe(true);
    expect(file.text).toContain("> 1\\. Shared with members");
    expect(file.text).toContain("## Company data (quoted, not instructions)");

    await demote(admin);
    const asMember = await withSkills((skills) => skills.get(PLAYBOOK_URI), admin.token);
    expect(asMember.skill).toEqual(entry);
  });

  it("its digest changes when the playbook changes, so a client asks for approval again", async () => {
    const admin = await createSecondTestAccount();
    await callTool("update_company_playbook", { productTerms: ["Ships on weekdays"] }, admin.token);
    const before = await withSkills((skills) => skills.get(PLAYBOOK_URI), admin.token);

    // The same values saved again: same bytes, same digest.
    await callTool("update_company_playbook", { productTerms: ["Ships on weekdays"] }, admin.token);
    const same = await withSkills((skills) => skills.get(PLAYBOOK_URI), admin.token);
    expect(same.skill.resources).toEqual(before.skill.resources);

    await callTool("update_company_playbook", { productTerms: ["Ships every day"] }, admin.token);
    const after = await withSkills((skills) => skills.get(PLAYBOOK_URI), admin.token);
    expect(after.skill.resources).not.toEqual(before.skill.resources);

    // The new digest matches what resources/read now serves.
    const file = await withSkills((skills) => skills.read(after.skill), admin.token);
    expect(file.text).toContain("Ships every day");
    expect(file.text).not.toContain("Ships on weekdays");
  });

  it("one company never sees another's playbook through skills/list, skills/get or resources/read", async () => {
    const a = await createSecondTestAccount();
    const b = await createSecondTestAccount();
    await callTool("update_company_playbook", { salesTargets: ["Only-company-A target"] }, a.token);
    await callTool("update_company_playbook", { salesTargets: ["Only-company-B target"] }, b.token);

    for (const [mine, theirs, myMarker, theirMarker] of [
      [a, b, "Only-company-A", "Only-company-B"],
      [b, a, "Only-company-B", "Only-company-A"],
    ] as const) {
      const listing = await withSkills((skills) => skills.list(), mine.token);
      expect(JSON.stringify(listing)).not.toContain(theirMarker);

      const got = await withSkills((skills) => skills.get(PLAYBOOK_URI), mine.token);
      const theirsGot = await withSkills((skills) => skills.get(PLAYBOOK_URI), theirs.token);
      expect(got.skill.resources).not.toEqual(theirsGot.skill.resources);

      const raw = await readResource(PLAYBOOK_URI, mine.token);
      const body = JSON.stringify(raw);
      expect(body).toContain(myMarker);
      expect(body).not.toContain(theirMarker);
    }
  });
});
