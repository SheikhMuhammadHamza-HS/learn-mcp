import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";
import { forTenant } from "../src/db";
import { IMPORT_HEADER, type ImportMessage } from "../src/imports";
import type { TenantContext } from "../src/tenant";
import { callTool, createSecondTestAccount, listTools, type TestAccount } from "./helpers";

// bulk_import_orders through the MCP server, against the real imports table
// (migration 0012). The queue is watched with a spy on the ORDER_IMPORTS
// binding, so these tests check what the tool sends, not what a consumer
// later does with it.

const CSV = [
  IMPORT_HEADER.join(","),
  "2026-12-01,a@example.com,Stapler,3",
  "2026-12-02,b@example.com,Pens,abc",
].join("\n");

function text(result: { content: unknown }): string {
  return (result.content as Array<{ text: string }>)[0].text;
}

function contextOf(account: TestAccount): TenantContext {
  return { orgId: account.orgId, userId: account.userId, role: "admin", tier: "shared", databaseBinding: null };
}

/** Turns an admin into a plain member. The role is read from D1 on every request, so it applies at once. */
async function demote(account: TestAccount): Promise<void> {
  await env.AUTH_DB.prepare("update member set role = 'member' where userId = ? and organizationId = ?")
    .bind(account.userId, account.orgId)
    .run();
}

async function importsOf(account: TestAccount) {
  const { rows } = await forTenant(contextOf(account), (client) =>
    client.query<{ import_id: string; created_by: string; label: string | null; status: string; total_rows: number; reason: string | null }>(
      "select import_id, created_by, label, status, total_rows, reason from imports where org_id = $1",
      [account.orgId],
    ),
  );
  return rows;
}

/** Records every message the tool sends, instead of putting it on the local queue. */
function spyOnQueue() {
  const sent: ImportMessage[] = [];
  const spy = vi.spyOn(env.ORDER_IMPORTS, "sendBatch").mockImplementation(async (batch) => {
    for (const request of batch) sent.push(request.body as ImportMessage);
    // The tool ignores the response; this is just its shape.
    return { metadata: { metrics: { backlogCount: 0, backlogBytes: 0 } } } as QueueSendBatchResponse;
  });
  return { sent, spy };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("bulk_import_orders", () => {
  it("is listed with write annotations that say it is not read-only, destructive or idempotent", async () => {
    const tool = (await listTools()).tools.find((t) => t.name === "bulk_import_orders");
    expect(tool?.annotations).toMatchObject({
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    });
  });

  it("records a queued import for the caller and sends its rows in the tenant envelope", async () => {
    const admin = await createSecondTestAccount();
    const { sent } = spyOnQueue();

    const result = await callTool("bulk_import_orders", { csv: CSV, label: "December" }, admin.token);
    expect(result.isError).toBeFalsy();
    const out = result.structuredContent as { importId: string; status: string; totalRows: number; messages: number };
    expect(out).toMatchObject({ status: "queued", totalRows: 2, messages: 1 });

    expect(await importsOf(admin)).toEqual([
      { import_id: out.importId, created_by: admin.userId, label: "December", status: "queued", total_rows: 2, reason: null },
    ]);

    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({
      v: 1,
      importId: out.importId,
      envelope: { orgId: admin.orgId, userId: admin.userId },
      rows: [
        { rowNumber: 2, quantity: "3" },
        // A bad value is carried as it is: the consumer fails that row alone.
        { rowNumber: 3, quantity: "abc" },
      ],
    });
    expect(sent[0].envelope.requestId).toEqual(expect.any(String));
  });

  it("splits 120 rows into 3 messages of at most 50", async () => {
    const admin = await createSecondTestAccount();
    const { sent } = spyOnQueue();
    const rows = Array.from({ length: 120 }, (_, i) => `2026-12-01,buyer${i}@example.com,Stapler,1`);
    const result = await callTool("bulk_import_orders", { csv: [IMPORT_HEADER.join(","), ...rows].join("\n") }, admin.token);
    expect(result.structuredContent).toMatchObject({ totalRows: 120, messages: 3 });
    expect(sent.map((message) => message.rows.length)).toEqual([50, 50, 20]);
  });

  it("a member can't call it: 403, nothing recorded and nothing queued", async () => {
    const account = await createSecondTestAccount();
    await demote(account);
    const { spy } = spyOnQueue();
    const denied = await callTool("bulk_import_orders", { csv: CSV }, account.token);
    expect(denied.isError).toBe(true);
    expect(text(denied)).toContain("403");
    expect(spy).not.toHaveBeenCalled();
    expect(await importsOf(account)).toEqual([]);
  });

  it("refuses a wrong header or an over-long field, and records and queues nothing", async () => {
    const admin = await createSecondTestAccount();
    const { spy } = spyOnQueue();
    for (const csv of [
      "date,email,product,qty\n2026-12-01,a@example.com,Stapler,1",
      `${IMPORT_HEADER.join(",")}\n2026-12-01,a@example.com,${"P".repeat(201)},1`,
    ]) {
      const refused = await callTool("bulk_import_orders", { csv }, admin.token);
      expect(refused.isError).toBe(true);
      expect(text(refused)).toMatch(/Nothing was queued\.$/);
    }
    expect(spy).not.toHaveBeenCalled();
    expect(await importsOf(admin)).toEqual([]);
  });

  it("marks the import failed when its rows can't be queued", async () => {
    const admin = await createSecondTestAccount();
    vi.spyOn(env.ORDER_IMPORTS, "sendBatch").mockRejectedValue(new Error("queue unavailable"));
    const result = await callTool("bulk_import_orders", { csv: CSV }, admin.token);
    expect(result.isError).toBe(true);
    expect(text(result)).toMatch(/marked failed and no orders will be imported/);
    const [record] = await importsOf(admin);
    expect(record).toMatchObject({ status: "failed", reason: expect.stringContaining("could not be queued") });
  });
});
