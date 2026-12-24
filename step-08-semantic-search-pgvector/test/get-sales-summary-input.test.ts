import { describe, expect, it } from "vitest";
import { callTool } from "./helpers";

// These check input validation only -- the cached test account is a
// brand-new company with no sales rows, so none of these calls need any
// seeded data to prove the point.
describe("get_sales_summary: input validation", () => {
  it("rejects a date that matches YYYY-MM-DD but isn't a real calendar date", async () => {
    const result = await callTool("get_sales_summary", { groupBy: "month", dateFrom: "2026-13-45" });
    expect(result.isError).toBe(true);
    const text = (result.content as Array<{ text: string }>)[0].text;
    // A schema-level rejection, not a raw Postgres cast error -- the tool
    // handler, and the database, never see this input.
    expect(text.toLowerCase()).toContain("calendar date");
  });

  it("rejects dateFrom after dateTo with a clear, recoverable error", async () => {
    const result = await callTool("get_sales_summary", {
      groupBy: "month",
      dateFrom: "2026-06-01",
      dateTo: "2026-01-01",
    });
    expect(result.isError).toBe(true);
    const text = (result.content as Array<{ text: string }>)[0].text;
    expect(text).toContain("2026-06-01");
    expect(text).toContain("2026-01-01");
  });

  it("accepts a real, in-order date range with no data", async () => {
    const result = await callTool("get_sales_summary", {
      groupBy: "month",
      dateFrom: "2026-01-01",
      dateTo: "2026-06-01",
    });
    expect(result.isError).toBeFalsy();
    const { rows, capped } = result.structuredContent as { rows: unknown[]; capped: boolean };
    expect(rows).toEqual([]);
    expect(capped).toBe(false);
  });
});
