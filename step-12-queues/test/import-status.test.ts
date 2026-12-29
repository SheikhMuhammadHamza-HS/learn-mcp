import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";
import { forTenant } from "../src/db";
import { markImportFailed } from "../src/sql";
import { callTool, connectAsCompany, createSecondTestAccount, listTools } from "./helpers";
import { deliver, newCompany, startImport, withRows, type Company } from "./import-helpers";

// get_import_status through the MCP server, on imports the real consumer
// has processed. Every company is a fresh sign-up (see test/import-helpers.ts).

interface StatusResult {
  importId: string;
  label: string | null;
  status: string;
  finished: boolean;
  reason: string | null;
  totalRows: number;
  done: number;
  failed: number;
  pending: number;
  notProcessed: number;
  failedRows: Array<{ rowNumber: number; reason: string }>;
  nextFailedCursor: number | null;
  topReasons: Array<{ reason: string; rows: number }>;
  finishedAt: string | null;
}

async function status(company: Company, args: Record<string, unknown>, token = company.account.token) {
  return callTool("get_import_status", args, token);
}

async function statusOf(company: Company, args: Record<string, unknown>): Promise<StatusResult> {
  const result = await status(company, args);
  expect(result.isError, JSON.stringify(result.content)).toBeFalsy();
  return result.structuredContent as StatusResult;
}

function text(result: { content: unknown }): string {
  return (result.content as Array<{ text: string }>)[0].text;
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("get_import_status", () => {
  it("is listed as read-only and idempotent", async () => {
    const tool = (await listTools()).tools.find((t) => t.name === "get_import_status");
    expect(tool?.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false });
  });

  it("a queued import: nothing done yet, every row waiting, not finished", async () => {
    const company = await newCompany();
    const { importId } = await startImport(company, [
      `2026-12-01,${company.email},${company.product},1`,
      `2026-12-02,${company.email},${company.product},2`,
    ]);
    expect(await statusOf(company, { importId })).toMatchObject({
      status: "queued",
      finished: false,
      totalRows: 2,
      done: 0,
      failed: 0,
      pending: 2,
      notProcessed: 0,
      failedRows: [],
      nextFailedCursor: null,
      topReasons: [],
      finishedAt: null,
    });
  });

  it("a finished import: rows done, rows failed with their reasons, finished", async () => {
    const company = await newCompany();
    const { importId, messages } = await startImport(company, [
      `2026-12-01,${company.email},${company.product},1`,
      `2026-12-02,${company.email},${company.product},abc`,
      `2026-12-03,nobody@example.com,${company.product},1`,
    ]);
    await deliver(messages);
    const result = await status(company, { importId });
    const out = result.structuredContent as StatusResult;
    expect(out).toMatchObject({ status: "done", finished: true, done: 1, failed: 2, pending: 0, notProcessed: 0, reason: null });
    expect(out.finishedAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
    expect(out.failedRows).toEqual([
      { rowNumber: 3, reason: expect.stringContaining('quantity "abc"') },
      { rowNumber: 4, reason: expect.stringContaining("No customer with the email") },
    ]);
    expect(text(result)).toMatch(/is done, finished\. 1 done, 2 failed of 3 rows\./);
    // The text alone names the failed rows, with their real values.
    expect(text(result)).toContain('Failed rows on this page: row 3: quantity "abc" must be a whole number');
    expect(text(result)).toContain('| row 4: No customer with the email "nobody@example.com" in your company.');
  });

  it("many failures stay small: one page of rows, a cursor for the next, and the reasons summed up", async () => {
    const company = await newCompany();
    const rows = [
      ...Array.from({ length: 25 }, (_, i) => `2026-12-01,nobody@example.com,${company.product},${i + 1}`),
      ...Array.from({ length: 5 }, () => `2026-12-01,${company.email},${company.product},abc`),
    ];
    const { importId, messages } = await startImport(company, rows);
    await deliver(messages);

    const first = await statusOf(company, { importId });
    expect(first).toMatchObject({ done: 0, failed: 30, finished: true });
    expect(first.failedRows).toHaveLength(10);
    expect(first.failedRows[0].rowNumber).toBe(2);
    expect(first.nextFailedCursor).toBe(11);
    expect(first.topReasons).toEqual([
      { reason: 'No customer with the email "..." in your company.', rows: 25 },
      { reason: 'quantity "..." must be a whole number from 1 to 10000.', rows: 5 },
    ]);

    const second = await statusOf(company, { importId, failedLimit: 50, failedCursor: first.nextFailedCursor });
    expect(second.failedRows.map((r) => r.rowNumber)).toEqual(Array.from({ length: 20 }, (_, i) => i + 12));
    expect(second.nextFailedCursor).toBeNull();
  });

  it("topReasons counts rows that failed the same way with different values as one reason; failedRows keeps the values", async () => {
    const company = await newCompany();
    const emails = Array.from({ length: 12 }, (_, i) => `nobody-${i}@example.com`);
    const { importId, messages } = await startImport(company, [
      ...emails.map((email) => `2026-12-01,${email},${company.product},1`),
      // A value holding a double quote is still masked whole.
      `2026-12-01,"odd""quote@example.com",${company.product},1`,
      `2026-12-01,${company.email},No Such Product,1`,
      `2026-12-01,${company.email},Another Missing Product,1`,
      `2026-12-01,${company.email},${company.product},xyz`,
    ]);
    await deliver(messages);

    const out = await statusOf(company, { importId, failedLimit: 50 });
    expect(out).toMatchObject({ failed: 16, done: 0 });
    expect(out.topReasons).toEqual([
      { reason: 'No customer with the email "..." in your company.', rows: 13 },
      { reason: 'No product named exactly "..." in your company.', rows: 2 },
      { reason: 'quantity "..." must be a whole number from 1 to 10000.', rows: 1 },
    ]);
    expect(out.failedRows.map((r) => r.reason)).toEqual([
      ...emails.map((email) => `No customer with the email "${email}" in your company.`),
      'No customer with the email "odd"quote@example.com" in your company.',
      'No product named exactly "No Such Product" in your company.',
      'No product named exactly "Another Missing Product" in your company.',
      expect.stringContaining('quantity "xyz"'),
    ]);
  });

  it("a refused import is finished, gives its reason, and counts the rows it never processed", async () => {
    const company = await newCompany();
    const { importId, messages } = await startImport(company, [
      `2026-12-01,${company.email},${company.product},1`,
      `2026-12-02,${company.email},${company.product},2`,
      `2026-12-03,${company.email},${company.product},3`,
    ]);
    await deliver([withRows(messages[0], [2])]);
    await env.AUTH_DB.prepare("update member set role = 'member' where userId = ? and organizationId = ?")
      .bind(company.ctx.userId, company.ctx.orgId)
      .run();
    await deliver([withRows(messages[0], [3, 4])]);

    // Still a member, so they may still check their own import.
    expect(await statusOf(company, { importId })).toMatchObject({
      status: "refused",
      finished: true,
      done: 1,
      failed: 0,
      pending: 0,
      notProcessed: 2,
      reason: expect.stringContaining("no longer an admin"),
    });
  });

  it("a failed import is finished and gives its reason", async () => {
    const company = await newCompany();
    const { importId } = await startImport(company, [`2026-12-01,${company.email},${company.product},1`]);
    await forTenant(company.ctx, (client) => markImportFailed(client, company.ctx.orgId, importId, "Its rows could not be queued."));
    expect(await statusOf(company, { importId })).toMatchObject({
      status: "failed",
      finished: true,
      notProcessed: 1,
      pending: 0,
      reason: "Its rows could not be queued.",
    });
  });

  it("shows only the caller's own imports: another user in the same company, and another company, get not found", async () => {
    const owner = await newCompany();
    const { importId } = await startImport(owner, [`2026-12-01,${owner.email},${owner.product},1`]);

    // A second user, made a member of the owner's company and connected as it.
    const colleague = await createSecondTestAccount();
    await env.AUTH_DB.prepare("insert into member (id, organizationId, userId, role, createdAt) values (?, ?, ?, 'member', ?)")
      .bind(crypto.randomUUID(), owner.ctx.orgId, colleague.userId, new Date().toISOString())
      .run();
    const colleagueInOwner = await connectAsCompany(colleague, owner.ctx.orgId);
    expect(colleagueInOwner.orgId).toBe(owner.ctx.orgId);

    const outsider = await createSecondTestAccount();
    for (const token of [colleagueInOwner.token, outsider.token]) {
      const result = await status(owner, { importId }, token);
      expect(result.isError).toBe(true);
      expect(text(result)).toMatch(/^No import [0-9a-f-]+ that you started in this company/);
      expect(result.structuredContent).toBeUndefined();
    }
    // The owner still sees it.
    expect(await statusOf(owner, { importId })).toMatchObject({ status: "queued" });
  });

  it("refuses an importId that isn't a UUID", async () => {
    const company = await newCompany();
    const result = await status(company, { importId: "not-a-uuid" });
    expect(result.isError).toBe(true);
  });
});
