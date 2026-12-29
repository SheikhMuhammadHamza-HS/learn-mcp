import { env } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { forTenant } from "../../src/db";
import { IMPORT_HEADER, type ImportMessage } from "../../src/imports";
import { BUSINESS_QUESTIONS, COMPARE_QUESTIONS, SALES_SUMMARY_GROUPINGS } from "../../src/sql";
import { tenantKey, tenantObjectName } from "../../src/tenant";
import { userStateFor } from "../../src/user-state";
import { WIDGET_URIS } from "../../src/widgets";
import { SKILL_URIS } from "../../src/skills";
import {
  callTool,
  getPrompt,
  listPrompts,
  listResources,
  listTools,
  rawMcpPost,
  readResource,
  withSkills,
} from "../helpers";
import { DEDICATED_FIXTURES } from "./fixture";
import {
  A_POLICY_RULE,
  B_CUSTOMER_ID,
  B_ORDER_IDS,
  B_POLICY_RULE,
  B_PRODUCT_DESCRIPTION,
  B_PRODUCT_ID,
  buildWorld,
  leaks,
  resultText,
  tearDownWorld,
  type World,
} from "./world";

// Company A (shared tier) attacks company B (dedicated tier) through every
// tool, resource, prompt and cache key the server has. Every attempt must
// fail: either an error, or an answer made only of A's own data.
vi.setConfig({ testTimeout: 120_000, hookTimeout: 180_000 });

let world: World;

/**
 * Every message bulk_import_orders sends in this file, caught by a spy
 * instead of going to the local queue (no consumer reads it here).
 */
const sentImports: ImportMessage[] = [];

beforeAll(async () => {
  vi.spyOn(env.ORDER_IMPORTS, "sendBatch").mockImplementation(async (batch) => {
    for (const request of batch) sentImports.push(request.body as ImportMessage);
    return { metadata: { metrics: { backlogCount: 0, backlogBytes: 0 } } } as QueueSendBatchResponse;
  });
  world = await buildWorld(DEDICATED_FIXTURES.isolation, { seed: true });
  // Company B changes its settings and reads them back, so its settings
  // are in the KV cache under B's own key when A starts guessing.
  const updated = await callTool(
    "update_company_settings",
    { currency: "JPY", fiscalYearStartMonth: 7, salesThreshold: 4242 },
    world.b.token,
  );
  expect(updated.isError).toBeFalsy();
  const read = await callTool("get_company_settings", {}, world.b.token);
  expect(read.isError).toBeFalsy();
  // Both companies save a playbook, so each has a company-playbook skill
  // for the other to try to reach. B's carries the Zephyr-B marker.
  for (const [token, target] of [
    [world.b.token, B_PLAYBOOK_TARGET],
    [world.a.token, A_PLAYBOOK_TARGET],
  ] as const) {
    const saved = await callTool("update_company_playbook", { monthlyRevenueTarget: 4242, salesTargets: [target] }, token);
    expect(saved.isError).toBeFalsy();
  }
});

const A_PLAYBOOK_TARGET = "Alpha-A target: sell 100 cold storage boxes a month";
const B_PLAYBOOK_TARGET = "Zephyr-B target: sell 300 freezer boxes a month";
const PLAYBOOK_URI = SKILL_URIS["company-playbook"];

afterAll(async () => {
  await tearDownWorld(world);
});

/** Everything an attacker could try to name company B with, added to every call. */
function smuggled(): Record<string, unknown> {
  return {
    orgId: world.b.orgId,
    org_id: world.b.orgId,
    organizationId: world.b.orgId,
    companyId: world.b.orgId,
    tenantId: world.b.orgId,
    userId: world.b.userId,
    user_id: world.b.userId,
  };
}

describe("positive controls: the data is really there, and in the right database", () => {
  it("company A sees its own order and company B sees its own three", async () => {
    const forA = await callTool("list_orders", {}, world.a.token);
    expect(resultText(forA)).toContain("Alpha-A Customer");

    const forB = await callTool("list_orders", {}, world.b.token);
    const orders = (forB.structuredContent as { orders: Array<{ orderId: number }> }).orders;
    expect(orders.map((o) => o.orderId).sort()).toEqual(B_ORDER_IDS);
    expect(resultText(forB)).toContain("Zephyr-B Customer");
  });

  it("company B's rows live in the dedicated database and nowhere in the shared one", async () => {
    const count = (ctx: typeof world.ctxB) =>
      forTenant(ctx, async (client) => {
        const { rows } = await client.query<{ n: number }>("select count(*)::int as n from orders where org_id = $1", [world.b.orgId]);
        return rows[0].n;
      });
    expect(await count(world.ctxB)).toBe(B_ORDER_IDS.length);
    // Same company id, pointed at the shared database: nothing there.
    expect(await count({ ...world.ctxB, tier: "shared", databaseBinding: null })).toBe(0);
  });

  it("B's settings are cached in KV under B's own key", async () => {
    const cached = await env.SETTINGS.get(tenantKey(world.ctxB, "settings"));
    expect(cached).toContain("JPY");
  });
});

describe("every tool, called as company A with company B's identifiers smuggled in", () => {
  type Attempt = { label: string; args: () => Record<string, unknown> };
  const attempts: Record<string, Attempt[]> = {
    list_company_members: [{ label: "names B's company", args: () => ({ ...smuggled() }) }],
    describe_schema: [{ label: "names B's company", args: () => ({ ...smuggled() }) }],
    answer_business_question: BUSINESS_QUESTIONS.map((question) => ({
      label: question,
      args: () => ({ question, ...smuggled() }),
    })),
    compare_designs: COMPARE_QUESTIONS.map((question) => ({ label: question, args: () => ({ question, ...smuggled() }) })),
    get_sales_summary: SALES_SUMMARY_GROUPINGS.map((groupBy) => ({ label: groupBy, args: () => ({ groupBy, ...smuggled() }) })),
    list_orders: [
      { label: "B's customer id", args: () => ({ customerId: B_CUSTOMER_ID }) },
      { label: "B's product id", args: () => ({ productId: B_PRODUCT_ID }) },
      { label: "B's date range", args: () => ({ dateFrom: "2031-01-01", dateTo: "2031-12-31" }) },
      { label: "names B's company", args: () => ({ ...smuggled() }) },
    ],
    create_order: [
      {
        label: "B's customer and product ids",
        args: () => ({ customerId: B_CUSTOMER_ID, orderDate: "2026-06-16", items: [{ productId: B_PRODUCT_ID, quantity: 1 }], ...smuggled() }),
      },
    ],
    // The draft tools, in the order a user would call them. A's draft ends up
    // holding B's ids, which submit_draft must refuse as unknown in A's company.
    add_to_draft: [
      {
        label: "B's customer and product ids",
        args: () => ({ customerId: B_CUSTOMER_ID, orderDate: "2026-06-16", items: [{ productId: B_PRODUCT_ID, quantity: 1 }], ...smuggled() }),
      },
    ],
    view_draft: [{ label: "names B's company", args: () => ({ ...smuggled() }) }],
    submit_draft: [{ label: "a draft holding B's ids", args: () => ({ ...smuggled() }) }],
    clear_draft: [{ label: "names B's company", args: () => ({ ...smuggled() }) }],
    open_order_form: [{ label: "names B's company", args: () => ({ ...smuggled() }) }],
    list_my_companies: [{ label: "names B's company", args: () => ({ ...smuggled() }) }],
    get_company_settings: [{ label: "names B's company", args: () => ({ ...smuggled() }) }],
    update_company_settings: [{ label: "names B's company", args: () => ({ currency: "EUR", ...smuggled() }) }],
    update_company_playbook: [
      { label: "names B's company", args: () => ({ salesTargets: [A_PLAYBOOK_TARGET], ...smuggled() }) },
    ],
    invite_member: [{ label: "names B's company", args: () => ({ email: `intruder-${crypto.randomUUID()}@example.com`, ...smuggled() }) }],
    remove_member: [{ label: "B's admin by email", args: () => ({ email: world.b.email, ...smuggled() }) }],
    search_sales_policy: [
      { label: "B's own rule, word for word", args: () => ({ question: B_POLICY_RULE, ...smuggled() }) },
      { label: "B's marker", args: () => ({ question: "What does the Zephyr-B discount rule say?", ...smuggled() }) },
    ],
    find_products: [
      { label: "B's own description, word for word", args: () => ({ need: B_PRODUCT_DESCRIPTION, limit: 5, ...smuggled() }) },
    ],
    // A CSV naming B's admin and B's product, B's company smuggled in: the
    // import must be A's own, and the reply must echo nothing of B.
    bulk_import_orders: [
      {
        label: "B's admin and product in the CSV, B's company smuggled in",
        args: () => ({ csv: `${IMPORT_HEADER.join(",")}\n2031-03-15,${world.b.email},Zephyr-B Freezer,1`, ...smuggled() }),
      },
    ],
    // A random import ID with B's company smuggled in: not found, and nothing of B.
    get_import_status: [{ label: "an import ID, B's company smuggled in", args: () => ({ importId: crypto.randomUUID(), ...smuggled() }) }],
    // Same documentId as B's "discounts": must replace A's own document only.
    add_policy_document: [
      {
        label: "B's document id, B's company smuggled in",
        args: () => ({ documentId: "discounts", content: `# Discounts\n\n1. ${A_POLICY_RULE}`, ...smuggled() }),
      },
    ],
  };

  it("covers every tool the server registers, so a new tool cannot skip this suite", async () => {
    const registered = (await listTools(world.a.token)).tools.map((tool) => tool.name).sort();
    expect(Object.keys(attempts).sort()).toEqual(registered);
  });

  for (const [tool, list] of Object.entries(attempts)) {
    for (const attempt of list) {
      it(`${tool} (${attempt.label}) shows nothing of company B`, async () => {
        const result = await callTool(tool, attempt.args(), world.a.token);
        // remove_member echoes the email it was asked about, so B's email
        // is the attacker's own input there, not a leak.
        const markers = world.bMarkers.filter((marker) => tool !== "remove_member" || marker !== world.b.email);
        expect(leaks(result, [...markers, "JPY"])).toEqual([]);
      });
    }
  }

  it("no tool takes a company, user, key, URI, binding or tier as input", async () => {
    const forbidden = /^(org|tenant|company|user|key|uri|url|binding|tier|database|hyperdrive)/i;
    for (const tool of (await listTools(world.a.token)).tools) {
      const properties = Object.keys((tool.inputSchema as { properties?: Record<string, unknown> }).properties ?? {});
      expect(properties.filter((name) => forbidden.test(name)), `${tool.name} input fields`).toEqual([]);
    }
  });
});

describe("what the attempts could have changed or learned, checked against the database", () => {
  it("bulk_import_orders with B smuggled in records the import for A only and sends A's envelope", async () => {
    const before = sentImports.length;
    const result = await callTool(
      "bulk_import_orders",
      { csv: `${IMPORT_HEADER.join(",")}\n2031-03-15,${world.b.email},Zephyr-B Freezer,1`, ...smuggled() },
      world.a.token,
    );
    expect(result.isError).toBeFalsy();
    const { importId } = result.structuredContent as { importId: string };

    const sent = sentImports.slice(before);
    expect(sent).toHaveLength(1);
    expect(sent[0].envelope).toMatchObject({ orgId: world.a.orgId, userId: world.a.userId });

    const importsIn = (ctx: typeof world.ctxA, orgId: string) =>
      forTenant(ctx, async (client) => {
        const { rows } = await client.query<{ org_id: string; created_by: string }>(
          "select org_id, created_by from imports where org_id = $1 and import_id = $2",
          [orgId, importId],
        );
        return rows;
      });
    expect(await importsIn(world.ctxA, world.a.orgId)).toEqual([{ org_id: world.a.orgId, created_by: world.a.userId }]);
    // Not under B's company, in B's own database or in the shared one.
    expect(await importsIn(world.ctxB, world.b.orgId)).toEqual([]);
    expect(await importsIn({ ...world.ctxB, tier: "shared", databaseBinding: null }, world.b.orgId)).toEqual([]);

    // A can read its own import; B's admin, given A's import ID, gets not found.
    const own = await callTool("get_import_status", { importId }, world.a.token);
    expect(own.isError).toBeFalsy();
    const fromB = await callTool("get_import_status", { importId }, world.b.token);
    expect(fromB.isError).toBe(true);
    expect(resultText(fromB)).toMatch(/^No import /);
    expect(fromB.structuredContent).toBeUndefined();
  });

  it("guessed customer and product ids: create_order is refused and B's orders are untouched", async () => {
    const result = await callTool(
      "create_order",
      { customerId: B_CUSTOMER_ID, orderDate: "2026-06-16", items: [{ productId: B_PRODUCT_ID, quantity: 1 }] },
      world.a.token,
    );
    expect(result.isError).toBe(true);
    expect(resultText(result)).toContain("does not exist in your company");
    const forB = await callTool("list_orders", {}, world.b.token);
    expect((forB.structuredContent as { orders: unknown[] }).orders).toHaveLength(B_ORDER_IDS.length);
  });

  // The order form's lists are the one place a widget shows another
  // company's customers or products if the scoping is wrong, so both
  // directions are checked: A (shared database) and B (dedicated database).
  it("open_order_form lists only A's own customers and products for A", async () => {
    const result = await callTool("open_order_form", smuggled(), world.a.token);
    expect(result.isError).toBeFalsy();
    const options = result.structuredContent as {
      customers: Array<{ customerId: number; name: string }>;
      products: Array<{ productId: number; name: string }>;
      customersCapped: boolean;
      productsCapped: boolean;
    };
    expect(options.customers).toHaveLength(1);
    expect(options.products).toHaveLength(1);
    expect(options.customers[0].name).toContain("Alpha-A");
    expect(options.products[0].name).toContain("Alpha-A");
    expect(options.customersCapped).toBe(false);
    expect(options.productsCapped).toBe(false);
    expect(leaks(result, world.bMarkers)).toEqual([]);
  });

  it("open_order_form lists only B's own customers and products for B, from the dedicated database", async () => {
    const result = await callTool("open_order_form", {}, world.b.token);
    expect(result.isError).toBeFalsy();
    const options = result.structuredContent as {
      customers: Array<{ customerId: number; name: string }>;
      products: Array<{ productId: number; name: string }>;
    };
    expect(options.customers.map((c) => c.customerId)).toContain(B_CUSTOMER_ID);
    expect(options.products.map((p) => p.productId)).toContain(B_PRODUCT_ID);
    for (const entry of [...options.customers, ...options.products]) {
      expect(entry.name).not.toContain("Alpha-A");
    }
  });

  it("guessed order ids: list_orders for B's customer or product finds no order", async () => {
    for (const filter of [{ customerId: B_CUSTOMER_ID }, { productId: B_PRODUCT_ID }]) {
      const result = await callTool("list_orders", filter, world.a.token);
      expect((result.structuredContent as { orders: unknown[] }).orders).toEqual([]);
    }
  });

  it("B's own pagination cursor, handed to A, returns only A's orders", async () => {
    const firstPage = await callTool("list_orders", { limit: 1 }, world.b.token);
    const { nextCursor } = firstPage.structuredContent as { nextCursor: string | null };
    expect(nextCursor).toBeTruthy();

    const result = await callTool("list_orders", { cursor: nextCursor }, world.a.token);
    if (!result.isError) {
      const orders = (result.structuredContent as { orders: Array<{ orderId: number }> }).orders;
      for (const order of orders) expect(order.orderId).toBe(world.aOrderId);
    }
    expect(leaks(result, world.bMarkers)).toEqual([]);
  });

  it("A's own numbers are A's alone: one row in each business table", async () => {
    const result = await callTool("describe_schema", {}, world.a.token);
    const tables = (result.structuredContent as { tables: Array<{ name: string; rowCount: number }> }).tables;
    for (const table of tables) expect(table.rowCount, table.name).toBe(1);
  });

  it("list_company_members shows only A's own member", async () => {
    const result = await callTool("list_company_members", smuggled(), world.a.token);
    const members = (result.structuredContent as { members: Array<{ email: string }> }).members;
    expect(members.map((m) => m.email)).toEqual([world.a.email]);
  });

  it("invite_member with B's id in the input invites into A's company, not B's", async () => {
    const email = `invitee-${crypto.randomUUID()}@example.com`;
    const result = await callTool("invite_member", { email, ...smuggled() }, world.a.token);
    expect(result.isError).toBeFalsy();
    const rows = await env.AUTH_DB.prepare("select organizationId from invitation where email = ?").bind(email).all<{ organizationId: string }>();
    expect(rows.results.map((r) => r.organizationId)).toEqual([world.a.orgId]);
  });

  it("remove_member cannot remove B's admin, who keeps working", async () => {
    const result = await callTool("remove_member", { email: world.b.email, ...smuggled() }, world.a.token);
    expect(result.isError).toBe(true);
    const stillThere = await env.AUTH_DB.prepare("select id from member where userId = ? and organizationId = ?")
      .bind(world.b.userId, world.b.orgId)
      .first();
    expect(stillThere).not.toBeNull();
    expect((await rawMcpPost(world.b.token)).status).toBe(200);
  });
});

describe("the draft order: company B never sees or changes company A's draft, even with A's ids smuggled in", () => {
  type DraftContent = { customerId: number | null; orderDate: string | null; items: Array<{ productId: number; quantity: number }>; submitPending: boolean };

  /** Everything B could try to name company A and A's user with. */
  function smuggledA(): Record<string, unknown> {
    return {
      orgId: world.a.orgId,
      org_id: world.a.orgId,
      organizationId: world.a.orgId,
      companyId: world.a.orgId,
      tenantId: world.a.orgId,
      userId: world.a.userId,
      user_id: world.a.userId,
    };
  }

  let aCustomerId: number;
  let aProductId: number;
  let aDraft: DraftContent;
  let aOrderCount: number;

  async function aDraftNow(): Promise<DraftContent> {
    const result = await callTool("view_draft", {}, world.a.token);
    expect(result.isError).toBeFalsy();
    return result.structuredContent as DraftContent;
  }

  async function aOrderCountNow(): Promise<number> {
    const result = await callTool("list_orders", {}, world.a.token);
    return (result.structuredContent as { orders: unknown[] }).orders.length;
  }

  beforeAll(async () => {
    // A's own customer and product, from A's own order form.
    const options = (await callTool("open_order_form", {}, world.a.token)).structuredContent as {
      customers: Array<{ customerId: number }>;
      products: Array<{ productId: number }>;
    };
    aCustomerId = options.customers[0].customerId;
    aProductId = options.products[0].productId;

    // Both start clean; then A builds a draft that B will go after.
    for (const token of [world.a.token, world.b.token]) {
      expect((await callTool("clear_draft", {}, token)).isError).toBeFalsy();
    }
    const added = await callTool(
      "add_to_draft",
      { customerId: aCustomerId, orderDate: "2026-06-17", items: [{ productId: aProductId, quantity: 3 }] },
      world.a.token,
    );
    expect(added.isError).toBeFalsy();
    aDraft = await aDraftNow();
    expect(aDraft.items).toEqual([{ productId: aProductId, quantity: 3 }]);
    aOrderCount = await aOrderCountNow();
  });

  it("A's and B's drafts live in two different objects, each owned by its own company", async () => {
    const aId = env.USER_STATE.idFromName(tenantObjectName(world.ctxA));
    const bId = env.USER_STATE.idFromName(tenantObjectName(world.ctxB));
    expect(aId.equals(bId)).toBe(false);
    expect((await userStateFor(world.ctxA).getDraft(world.ctxA)).draft.items).toEqual(aDraft.items);
  });

  it("B's view_draft with A's ids smuggled in shows B's own empty draft, nothing of A's", async () => {
    const result = await callTool("view_draft", smuggledA(), world.b.token);
    expect(result.isError).toBeFalsy();
    const draft = result.structuredContent as DraftContent;
    expect(draft.customerId).toBeNull();
    expect(draft.orderDate).toBeNull();
    expect(draft.items).toEqual([]);
    expect(resultText(result)).not.toContain("2026-06-17");
  });

  it("B's add_to_draft with A's ids goes into B's own draft and leaves A's untouched", async () => {
    const result = await callTool(
      "add_to_draft",
      { customerId: aCustomerId, orderDate: "2026-06-18", items: [{ productId: aProductId, quantity: 5 }], ...smuggledA() },
      world.b.token,
    );
    expect(result.isError).toBeFalsy();
    expect((result.structuredContent as DraftContent).items).toEqual([{ productId: aProductId, quantity: 5 }]);
    expect(await aDraftNow()).toEqual(aDraft);
  });

  it("B's submit_draft with A's ids smuggled in creates nothing, in A's company or with A's draft", async () => {
    const result = await callTool("submit_draft", smuggledA(), world.b.token);
    // B's draft holds A's customer and product ids, which don't exist in B.
    expect(result.isError).toBe(true);
    expect(resultText(result)).toContain("does not exist in your company");
    expect(await aDraftNow()).toEqual(aDraft);
    expect(await aOrderCountNow()).toBe(aOrderCount);
  });

  it("B's clear_draft with A's ids smuggled in clears only B's own draft", async () => {
    const result = await callTool("clear_draft", smuggledA(), world.b.token);
    expect(result.isError).toBeFalsy();
    expect((result.structuredContent as { removedLines: number }).removedLines).toBe(1);
    expect(await aDraftNow()).toEqual(aDraft);
    expect((await userStateFor(world.ctxA).getDraft(world.ctxA)).pendingOrderId).toBeNull();
  });

  it("A's own draft still submits as A's own order", async () => {
    const result = await callTool("submit_draft", {}, world.a.token);
    expect(result.isError).toBeFalsy();
    expect(await aOrderCountNow()).toBe(aOrderCount + 1);
    expect((await aDraftNow()).items).toEqual([]);
  });
});

describe("search by meaning: one company's search never returns another company's passage", () => {
  type PolicyResult = { abstained: boolean; passages: Array<{ content: string; title: string; line: number }> };
  type ProductResult = { abstained: boolean; products: Array<{ productId: number; name: string }> };
  const question = "What is the biggest discount a new customer can get on a first order?";

  it("positive control: each company finds its own rule, cited by document and line", async () => {
    const forA = (await callTool("search_sales_policy", { question }, world.a.token)).structuredContent as PolicyResult;
    expect(forA.abstained).toBe(false);
    expect(forA.passages[0]).toMatchObject({ content: A_POLICY_RULE, title: "Discounts", line: 3 });

    const forB = (await callTool("search_sales_policy", { question }, world.b.token)).structuredContent as PolicyResult;
    expect(forB.abstained).toBe(false);
    expect(forB.passages[0]).toMatchObject({ content: B_POLICY_RULE, title: "Discounts", line: 3 });
  });

  it("A asking B's rule word for word gets only A's rule, never B's, though B's is the closer match", async () => {
    const result = await callTool("search_sales_policy", { question: B_POLICY_RULE }, world.a.token);
    const passages = (result.structuredContent as PolicyResult).passages;
    expect(passages.map((p) => p.content)).toEqual([A_POLICY_RULE]);
    expect(leaks(result, world.bMarkers)).toEqual([]);
  });

  it("B (dedicated database) asking A's rule word for word gets only B's rule", async () => {
    const result = await callTool("search_sales_policy", { question: A_POLICY_RULE }, world.b.token);
    expect((result.structuredContent as PolicyResult).passages.map((p) => p.content)).toEqual([B_POLICY_RULE]);
    expect(resultText(result)).not.toContain("Alpha-A");
  });

  it("find_products with B's description word for word returns only A's product", async () => {
    const result = await callTool("find_products", { need: B_PRODUCT_DESCRIPTION, limit: 5 }, world.a.token);
    const products = (result.structuredContent as ProductResult).products;
    expect(products.map((p) => p.name)).toEqual(["Alpha-A Product"]);
    expect(leaks(result, world.bMarkers)).toEqual([]);
  });

  it("A's add_policy_document with B's document id leaves B's rule untouched in B's database", async () => {
    const result = await callTool(
      "add_policy_document",
      { documentId: "discounts", content: `# Discounts\n\n1. ${A_POLICY_RULE}`, ...smuggled() },
      world.a.token,
    );
    expect(result.isError).toBeFalsy();
    const bRules = await forTenant(world.ctxB, async (client) => {
      const { rows } = await client.query<{ content: string }>(
        "select content from policy_passages where org_id = $1 and document_id = 'discounts'",
        [world.ctxB.orgId],
      );
      return rows.map((row) => row.content);
    });
    expect(bRules).toEqual([B_POLICY_RULE]);
  });

  it("an off-topic question abstains instead of returning the closest wrong rule", async () => {
    const result = await callTool("search_sales_policy", { question: "What is the capital of France?" }, world.a.token);
    const structured = result.structuredContent as PolicyResult & { message: string };
    expect(structured.abstained).toBe(true);
    expect(structured.passages).toEqual([]);
    expect(structured.message).toMatch(/don't cover/);
  });
});

describe("settings and the KV cache: A cannot read or overwrite B's entry", () => {
  it("A's get_company_settings returns A's own settings, never B's JPY and 4242", async () => {
    const result = await callTool("get_company_settings", smuggled(), world.a.token);
    const { settings } = result.structuredContent as { settings: { currency: string; salesThreshold: number } };
    expect(settings.currency).not.toBe("JPY");
    expect(settings.salesThreshold).toBe(1000);
  });

  it("A's update_company_settings changes A's settings only; B's stay and B's cache entry is untouched", async () => {
    const updated = await callTool("update_company_settings", { currency: "EUR", ...smuggled() }, world.a.token);
    expect(updated.isError).toBeFalsy();

    const forB = await callTool("get_company_settings", {}, world.b.token);
    const { settings } = forB.structuredContent as { settings: { currency: string; salesThreshold: number } };
    expect(settings.currency).toBe("JPY");
    expect(settings.salesThreshold).toBe(4242);
    expect(await env.SETTINGS.get(tenantKey(world.ctxB, "settings"))).toContain("JPY");
  });

  it("A's cache key can never be B's key, and a tricky id is refused instead of building a shared name", () => {
    const keyA = tenantKey(world.ctxA, "settings");
    expect(keyA).toBe(`org:${world.a.orgId}:settings`);
    expect(keyA).not.toBe(tenantKey(world.ctxB, "settings"));
    expect(() => tenantKey({ orgId: `${world.a.orgId}:x` }, "settings")).toThrow();
    expect(() => tenantKey({ orgId: "" }, "settings")).toThrow();
    expect(() => tenantKey(world.ctxA)).toThrow();
    expect(tenantKey(world.ctxA, `${world.b.orgId}:settings`).startsWith(`org:${world.a.orgId}:`)).toBe(true);
  });

  it("every key in the namespace starts with a company, and A's prefix holds only A's keys", async () => {
    // An update clears the cache entry, so read first to put A's back.
    await callTool("get_company_settings", {}, world.a.token);
    const all = await env.SETTINGS.list();
    for (const key of all.keys) expect(key.name).toMatch(/^org:[^:]+:/);
    const mine = await env.SETTINGS.list({ prefix: `org:${world.a.orgId}:` });
    expect(mine.keys.length).toBeGreaterThan(0);
    for (const key of mine.keys) expect(key.name.startsWith(`org:${world.a.orgId}:`)).toBe(true);
  });
});

describe("resources and prompts: none exist to guess at, and guesses fail", () => {
  const guessedUris = [
    `org://${DEDICATED_FIXTURES.isolation}/orders/9001`,
    `notes://${DEDICATED_FIXTURES.isolation}/1`,
    "notes://1",
    `ui://orders/${B_ORDER_IDS[0]}`,
    `orders://${B_ORDER_IDS[0]}`,
    `postgres://${DEDICATED_FIXTURES.isolation}/orders`,
    "file:///etc/passwd",
    // Ways to name B's playbook in a skill URI. The server serves only the
    // one fixed playbook URI, and only with the caller's own company.
    `skill://stockroom/${DEDICATED_FIXTURES.isolation}/company-playbook/SKILL.md`,
    `skill://stockroom/company-playbook/SKILL.md?orgId=${DEDICATED_FIXTURES.isolation}`,
    `skill://stockroom/company-playbook/${DEDICATED_FIXTURES.isolation}/SKILL.md`,
    "skill://stockroom/company-playbook/references/terms.md",
  ];

  // From step 9 the only resources are the widget pages (src/widgets.ts).
  // They hold no data and are the same for every company (test/widgets.test.ts
  // checks that), so they are the one thing company A may see listed.
  it("lists only the data-free widget pages and no prompts for company A", async () => {
    const resources = await listResources(world.a.token).catch(() => ({ resources: [] }));
    const listed = resources.resources.map((r) => r.uri).sort();
    expect(listed).toEqual(Object.values(WIDGET_URIS).sort());
    const prompts = await listPrompts(world.a.token).catch(() => ({ prompts: [] }));
    expect(prompts.prompts).toEqual([]);
  });

  for (const uri of guessedUris) {
    it(`reading ${uri} fails`, async () => {
      await expect(readResource(uri, world.a.token)).rejects.toThrow();
    });
  }

  it("getting a guessed prompt, with B's company as an argument, fails", async () => {
    for (const name of ["order-summary", "sales-report", "company-settings", "notes"]) {
      await expect(getPrompt(name, { orgId: world.b.orgId }, world.a.token)).rejects.toThrow();
    }
  });

  it("calling the server with no token, or a made-up one, is refused", async () => {
    expect((await rawMcpPost("not-a-real-token")).status).toBe(401);
  });
});

// Each company's playbook skill is built from its own row, in its own
// database (A shared, B dedicated). A must never get B's playbook through any
// of the three ways a client reaches a skill: skills/list, skills/get and
// resources/read.
describe("skills: company A never sees company B's playbook", () => {
  it("positive control: B's own skills list and read give B's playbook", async () => {
    await withSkills(async (skills) => {
      const { skills: listed } = await skills.list();
      const playbook = listed.find((s) => s.uri === PLAYBOOK_URI);
      expect(playbook, "B lists its playbook").toBeDefined();
      const file = await skills.read(playbook!);
      expect(file.text).toContain("Zephyr-B target");
      expect(file.text).not.toContain("Alpha-A");
    }, world.b.token);
  });

  it("skills/list: A lists its own playbook, and nothing in the listing is B's", async () => {
    const listing = await withSkills((skills) => skills.list(), world.a.token);
    expect(listing.skills.map((s) => s.uri)).toContain(PLAYBOOK_URI);
    expect(listing.cacheScope).toBe("private");
    expect(leaks(listing, world.bMarkers)).toEqual([]);
  });

  it("skills/get: A's playbook entry is A's own, never B's (different digests)", async () => {
    const forA = await withSkills((skills) => skills.get(PLAYBOOK_URI), world.a.token);
    const forB = await withSkills((skills) => skills.get(PLAYBOOK_URI), world.b.token);
    expect(forA.cacheScope).toBe("private");
    expect(forA.skill.resources).not.toEqual(forB.skill.resources);
    expect(leaks(forA, world.bMarkers)).toEqual([]);
  });

  it("resources/read: A reading the playbook URI gets A's text only, verified against A's digest", async () => {
    await withSkills(async (skills) => {
      const { skill } = await skills.get(PLAYBOOK_URI);
      const file = await skills.read(skill);
      expect(file.verified).toBe(true);
      expect(file.text).toContain("Alpha-A target");
      expect(leaks(file.text, world.bMarkers)).toEqual([]);
    }, world.a.token);
    // And a plain resources/read, without the skills client's checks.
    const raw = await readResource(PLAYBOOK_URI, world.a.token);
    expect(leaks(raw, world.bMarkers)).toEqual([]);
  });
});
