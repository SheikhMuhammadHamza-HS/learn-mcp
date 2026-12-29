import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { lookupTenantRoute } from "../../src/db";
import { acceptInvitation } from "../../src/members";
import { BUSINESS_QUESTIONS, COMPARE_QUESTIONS, SALES_SUMMARY_GROUPINGS } from "../../src/sql";
import { resolveTenant } from "../../src/tenant";
import { userStateFor } from "../../src/user-state";
import { callTool, connectAsCompany, fetchFromWorker, listTools, rawMcpPost, type TestAccount } from "../helpers";
import { DEDICATED_FIXTURES } from "./fixture";
import { buildWorld, resultText, type World } from "./world";

// Who may speak for company B: switching to a company you do not belong to,
// and access after you are removed. Company A's admin is the attacker, and
// company B is the dedicated one.
vi.setConfig({ testTimeout: 120_000, hookTimeout: 180_000 });

let world: World;

beforeAll(async () => {
  world = await buildWorld(DEDICATED_FIXTURES.membership, { seed: false });
});

// One valid call per tool, for checking that every tool refuses a removed member.
const validCalls: Record<string, Record<string, unknown>> = {
  list_company_members: {},
  describe_schema: {},
  answer_business_question: { question: BUSINESS_QUESTIONS[0] },
  compare_designs: { question: COMPARE_QUESTIONS[0] },
  list_orders: {},
  get_sales_summary: { groupBy: SALES_SUMMARY_GROUPINGS[0] },
  create_order: { customerId: 1, orderDate: "2026-06-15", items: [{ productId: 1, quantity: 1 }] },
  open_order_form: {},
  list_my_companies: {},
  get_company_settings: {},
  update_company_settings: { currency: "EUR" },
  update_company_playbook: { salesTargets: ["Membership check target"] },
  invite_member: { email: "someone@example.com" },
  remove_member: { email: "someone@example.com" },
  search_sales_policy: { question: "What is the discount limit for a new customer?" },
  find_products: { need: "something for writing on paper" },
  add_policy_document: { documentId: "membership-check", content: "# Check\n1. A rule." },
  add_to_draft: { items: [{ productId: 1, quantity: 1 }] },
  view_draft: {},
  submit_draft: {},
  clear_draft: {},
  bulk_import_orders: { csv: "order_date,customer_email,product_name,quantity\n2026-06-15,someone@example.com,Stapler,1" },
  get_import_status: { importId: "00000000-0000-4000-8000-000000000000" },
};

/**
 * Tries to connect A as company B. Either the connection is refused, or (for
 * a user with a single company there is no company page to choose on) the
 * token is for A's own company. What must never happen: a token for B.
 */
async function connectAsBMustNotGiveB(): Promise<void> {
  try {
    const token = await connectAsCompany(world.a, world.b.orgId);
    expect(token.orgId).not.toBe(world.b.orgId);
    expect(token.orgId).toBe(world.a.orgId);
  } catch (error) {
    // A refusal is fine. An assertion failure above is not.
    if (error instanceof Error && error.name === "AssertionError") throw error;
  }
}

/** True if the call got through and did its work; false for a refusal (HTTP error or tool error). */
async function succeeded(tool: string, token: string): Promise<boolean> {
  try {
    const result = await callTool(tool, validCalls[tool], token);
    return !result.isError;
  } catch {
    return false;
  }
}

describe("switching to a company the user does not belong to", () => {
  it("connecting as B never gives A a token for B", async () => {
    await connectAsBMustNotGiveB();
  });

  it("the sign-in session cannot make B the active company either", async () => {
    const response = await fetchFromWorker(
      new Request(`${env.BETTER_AUTH_URL}/api/auth/organization/set-active`, {
        method: "POST",
        headers: { "content-type": "application/json", cookie: world.a.sessionCookie, origin: env.BETTER_AUTH_URL },
        body: JSON.stringify({ organizationId: world.b.orgId }),
      }),
    );
    expect(response.ok).toBe(false);
  });

  it("a token that names B for someone who is not a member is refused with 403 (the check every request makes)", async () => {
    const resolved = await resolveTenant({ sub: world.a.userId, orgId: world.b.orgId }, env.AUTH_DB, lookupTenantRoute);
    expect(resolved.ok).toBe(false);
    if (!resolved.ok) expect(resolved.status).toBe(403);
  });

  it("no tool switches company, and A's token still speaks only for A", async () => {
    const names = (await listTools(world.a.token)).tools.map((tool) => tool.name);
    expect(names.filter((name) => /switch|set_active|set_company|change_company|select_company/.test(name))).toEqual([]);

    const result = await callTool("list_my_companies", { orgId: world.b.orgId }, world.a.token);
    const companies = (result.structuredContent as { companies: Array<{ current: boolean }> }).companies;
    expect(companies).toHaveLength(1);
    expect(companies[0].current).toBe(true);
    expect(resultText(result)).not.toContain(world.b.orgId);
  });

  it("covers every tool the server registers, so a new tool cannot skip the removal check", async () => {
    const registered = (await listTools(world.a.token)).tools.map((tool) => tool.name).sort();
    expect(Object.keys(validCalls).sort()).toEqual(registered);
  });
});

describe("access after removal", () => {
  let invitationId: string;
  let memberInB: TestAccount;

  it("setup: B's admin invites A, A accepts, and A can now connect as B", async () => {
    const invited = await callTool("invite_member", { email: world.a.email, role: "member" }, world.b.token);
    expect(invited.isError).toBeFalsy();
    invitationId = (invited.structuredContent as { invitationId: string }).invitationId;

    // The server sends no email, so acceptance needs a verified address.
    await env.AUTH_DB.prepare("update user set emailVerified = 1 where id = ?").bind(world.a.userId).run();
    const accepted = await acceptInvitation({ id: world.a.userId, email: world.a.email, emailVerified: true }, invitationId);
    expect(accepted.ok).toBe(true);

    memberInB = await connectAsCompany(world.a, world.b.orgId);
    expect(memberInB.orgId).toBe(world.b.orgId);
  });

  it("while a member, A works in B as a member only: reads succeed, admin tools give 403", async () => {
    expect(await succeeded("describe_schema", memberInB.token)).toBe(true);
    const denied = await callTool("update_company_settings", { currency: "EUR" }, memberInB.token);
    expect(denied.isError).toBe(true);
    expect(resultText(denied)).toContain("403");
    // Bulk import is admin-only too, so a member of B can't queue orders into B.
    const importDenied = await callTool("bulk_import_orders", validCalls.bulk_import_orders, memberInB.token);
    expect(importDenied.isError).toBe(true);
    expect(resultText(importDenied)).toContain("403");
  });

  // A's draft in B lives in the object org:<B>:user:<A>. Built while A is a
  // member, so the checks after removal can prove none of the four draft
  // tools reached it.
  const DRAFT_IN_B = { customerId: 42, orderDate: "2026-06-19", items: [{ productId: 4, quantity: 2 }] };

  it("while a member, A can build a draft in B", async () => {
    const added = await callTool("add_to_draft", DRAFT_IN_B, memberInB.token);
    expect(added.isError).toBeFalsy();
    const viewed = await callTool("view_draft", {}, memberInB.token);
    expect(viewed.structuredContent).toMatchObject({ customerId: 42, orderDate: "2026-06-19", items: DRAFT_IN_B.items });
  });

  it("B's admin removes A", async () => {
    const removed = await callTool("remove_member", { email: world.a.email }, world.b.token);
    expect(removed.isError).toBeFalsy();
    const row = await env.AUTH_DB.prepare("select id from member where userId = ? and organizationId = ?")
      .bind(world.a.userId, world.b.orgId)
      .first();
    expect(row).toBeNull();
  });

  it("on the very next call A's still-valid token for B is refused with 403", async () => {
    expect((await rawMcpPost(memberInB.token)).status).toBe(403);
  });

  it("every tool refuses the removed member", async () => {
    for (const tool of Object.keys(validCalls)) {
      expect(await succeeded(tool, memberInB.token), tool).toBe(false);
    }
  });

  it("the removed member's draft tools read nothing and changed nothing in B", async () => {
    for (const tool of ["view_draft", "add_to_draft", "clear_draft", "submit_draft"]) {
      let result: Awaited<ReturnType<typeof callTool>> | undefined;
      try {
        result = await callTool(tool, validCalls[tool], memberInB.token);
      } catch {
        result = undefined; // refused at the HTTP layer (403): nothing came back at all
      }
      if (result) {
        expect(result.isError, tool).toBe(true);
        expect(result.structuredContent, tool).toBeUndefined();
      }
    }
    // Straight from the object: the draft is exactly as A left it, and no
    // submit was started, so no order was made from it either.
    const owner = { orgId: world.b.orgId, userId: world.a.userId };
    const view = await userStateFor(owner).getDraft(owner);
    expect(view.draft).toMatchObject(DRAFT_IN_B);
    expect(view.pendingOrderId).toBeNull();
    expect(view.lastOrder).toBeNull();
  });

  it("A cannot connect as B again, and the old invitation cannot be replayed", async () => {
    await connectAsBMustNotGiveB();
    const replay = await acceptInvitation({ id: world.a.userId, email: world.a.email, emailVerified: true }, invitationId);
    expect(replay.ok).toBe(false);
  });

  it("A's own company still works, B's admin is unaffected", async () => {
    expect(await succeeded("list_my_companies", world.a.token)).toBe(true);
    expect((await rawMcpPost(world.b.token)).status).toBe(200);
    const companies = (await callTool("list_my_companies", {}, world.a.token)).structuredContent as { companies: unknown[] };
    expect(companies.companies).toHaveLength(1);
  });
});
