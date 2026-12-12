import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { callTool, createSecondTestAccount, getCachedAccountIds } from "./helpers";

describe("notes are scoped per company and user", () => {
  it("one user can't read another user's note", async () => {
    const created = await callTool("create_note", {
      title: "Private to user one",
      body: "User two should never see this.",
    });
    const { id } = created.structuredContent as { id: string };

    const otherUser = await createSecondTestAccount();
    const result = await callTool("get_note", { id }, otherUser.token);

    // Scoped by KV key prefix, not by a permission check: to the second
    // user's call this ID simply doesn't exist, same as any other unknown ID.
    expect(result.isError).toBe(true);
    expect((result.content as Array<{ text: string }>)[0].text).toContain("list_notes");
  });

  it("one user's list_notes never shows another user's notes", async () => {
    await callTool("create_note", {
      title: "User one's note",
      body: "Should stay invisible to user two's list_notes.",
    });

    const otherUser = await createSecondTestAccount();
    const listed = await callTool("list_notes", {}, otherUser.token);
    const titles = (listed.structuredContent as { notes: Array<{ title: string }> }).notes.map(
      (note) => note.title,
    );

    expect(titles).not.toContain("User one's note");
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
