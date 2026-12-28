import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { requireAdmin, resolveTenant, tenantEnvelope, tenantKey, tenantObjectName } from "../src/tenant";
import { callTool, createSecondTestAccount, listTools, rawMcpPost } from "./helpers";

const sharedRoute = async () => ({ tier: "shared" as const, databaseBinding: null });

const A = { orgId: "orgA", userId: "userA" };
const B = { orgId: "orgB", userId: "userB" };

describe("tenantKey", () => {
  it("starts every key with the company", () => {
    expect(tenantKey(A, "settings")).toBe("org:orgA:settings");
    expect(tenantKey(A, "cache", "orders", "7")).toBe("org:orgA:cache:orders:7");
  });

  it("gives two companies different keys for the same name", () => {
    expect(tenantKey(A, "settings")).not.toBe(tenantKey(B, "settings"));
  });

  it("refuses no parts and empty parts", () => {
    expect(() => tenantKey(A)).toThrow();
    expect(() => tenantKey(A, "")).toThrow();
  });

  it("refuses a company ID that could collide with another name", () => {
    expect(() => tenantKey({ orgId: "orgA:user:x" }, "settings")).toThrow();
    expect(() => tenantKey({ orgId: "" }, "settings")).toThrow();
  });
});

describe("tenantObjectName", () => {
  it("names per-user state by company and user", () => {
    expect(tenantObjectName(A)).toBe("org:orgA:user:userA");
  });

  it("names company-wide state by company alone", () => {
    expect(tenantObjectName(A, "org")).toBe("org:orgA");
  });

  it("never gives two different company/user pairs the same name", () => {
    expect(tenantObjectName({ orgId: "orgA", userId: "userB" })).not.toBe(tenantObjectName(B));
    expect(() => tenantObjectName({ orgId: "orgA", userId: "x:user:y" })).toThrow();
  });
});

describe("tenantEnvelope", () => {
  it("carries the company, the user and a request ID", () => {
    expect(tenantEnvelope(A, "req-1")).toEqual({ orgId: "orgA", userId: "userA", requestId: "req-1" });
  });

  it("makes a fresh request ID when none is given", () => {
    const first = tenantEnvelope(A);
    const second = tenantEnvelope(A);
    expect(first.requestId).not.toBe(second.requestId);
    expect(Object.keys(first).sort()).toEqual(["orgId", "requestId", "userId"]);
  });
});

describe("requireAdmin", () => {
  it("lets an admin through and gives a member a 403-style error", () => {
    expect(requireAdmin({ ...A, role: "admin", tier: "shared", databaseBinding: null }, "some_tool")).toBeUndefined();
    const denied = requireAdmin({ ...A, role: "member", tier: "shared", databaseBinding: null }, "some_tool");
    expect(denied?.isError).toBe(true);
    expect((denied?.content[0] as { text: string }).text).toContain("403");
  });
});

describe("resolveTenant", () => {
  it("rejects a token that has no company or no user", async () => {
    const noOrg = await resolveTenant({ sub: "u1" }, env.AUTH_DB, sharedRoute);
    const noUser = await resolveTenant({ orgId: "o1" }, env.AUTH_DB, sharedRoute);
    expect(noOrg).toMatchObject({ ok: false, status: 401 });
    expect(noUser).toMatchObject({ ok: false, status: 401 });
  });

  it("resolves company, user, current role and tier for a member", async () => {
    const account = await createSecondTestAccount();
    const resolved = await resolveTenant({ sub: account.userId, orgId: account.orgId }, env.AUTH_DB, sharedRoute);
    expect(resolved).toEqual({
      ok: true,
      tenant: { orgId: account.orgId, userId: account.userId, role: "admin", tier: "shared", databaseBinding: null },
    });
  });

  it("refuses a user who is a member of a different company, not the one in the token", async () => {
    const a = await createSecondTestAccount();
    const b = await createSecondTestAccount();
    const resolved = await resolveTenant({ sub: a.userId, orgId: b.orgId }, env.AUTH_DB, sharedRoute);
    expect(resolved).toMatchObject({ ok: false, status: 403 });
  });
});

describe("negative tests: authority changes take effect on the next call", () => {
  it("a removed member's token still verifies, but the next call is refused with 403", async () => {
    const account = await createSecondTestAccount();
    const before = await rawMcpPost(account.token);
    expect(before.status).toBe(200);

    await env.AUTH_DB.prepare("delete from member where userId = ? and organizationId = ?")
      .bind(account.userId, account.orgId)
      .run();

    const after = await rawMcpPost(account.token);
    expect(after.status).toBe(403);
    const body = (await after.json()) as { error: string; error_description: string };
    expect(body.error_description).toContain("no longer a member");
  });

  it("a demoted admin calling an admin tool is refused with the same token", async () => {
    const account = await createSecondTestAccount();
    const asAdmin = await callTool("list_company_members", {}, account.token);
    expect(asAdmin.isError).toBeFalsy();

    await env.AUTH_DB.prepare("update member set role = 'member' where userId = ? and organizationId = ?")
      .bind(account.userId, account.orgId)
      .run();

    const asMember = await callTool("list_company_members", {}, account.token);
    expect(asMember.isError).toBe(true);
    expect((asMember.content as Array<{ text: string }>)[0].text).toContain("403");
  });
});

describe("negative tests: no tool names a company or a user", () => {
  it("no tool's input schema has an org or user ID field", async () => {
    const { tools } = await listTools();
    expect(tools.length).toBeGreaterThan(0);
    const forbidden = /^(org_?id|organization_?id|org|company_?id|company|tenant_?id|tenant|user_?id|user)$/i;
    for (const tool of tools) {
      const properties = Object.keys((tool.inputSchema as { properties?: Record<string, unknown> }).properties ?? {});
      const offenders = properties.filter((name) => forbidden.test(name));
      expect(offenders, `${tool.name} accepts ${offenders.join(", ")}`).toEqual([]);
    }
  });

  it("an extra argument naming another company is ignored, and the call still answers for the caller's own company", async () => {
    const companyA = await createSecondTestAccount();
    const companyB = await createSecondTestAccount();

    const result = await callTool(
      "list_company_members",
      { orgId: companyB.orgId, organizationId: companyB.orgId, userId: companyB.userId },
      companyA.token,
    );

    expect(result.isError).toBeFalsy();
    const members = (result.structuredContent as { members: Array<{ userId: string }> }).members;
    expect(members.map((member) => member.userId)).toEqual([companyA.userId]);
  });
});
