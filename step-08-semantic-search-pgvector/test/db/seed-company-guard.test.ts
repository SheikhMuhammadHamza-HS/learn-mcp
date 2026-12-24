import { describe, expect, it } from "vitest";
import { assertLooksLikeCompanyId } from "../../scripts/seed-company";

describe("seed-company refuses anything that is not a company id", () => {
  it("accepts Better Auth style ids, uuids and the test fixture ids", () => {
    for (const id of ["NH493GyBVgOpGPime9O8GCqHwfdN1Iig", "11111111-1111-1111-1111-111111111111", "tenancy-test-dedicated-rls"]) {
      expect(() => assertLooksLikeCompanyId(id)).not.toThrow();
    }
  });

  it("refuses a connection string, and its error does not repeat it", () => {
    const secret = "postgresql://owner:hunter2@ep-example.neon.tech/db?sslmode=require";
    let message = "";
    try {
      assertLooksLikeCompanyId(secret);
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }
    expect(message).not.toBe("");
    expect(message).not.toContain("hunter2");
    expect(message).not.toContain("postgresql");
  });

  it("refuses empty, too short, too long and odd characters", () => {
    for (const bad of ["", "abc", "a".repeat(65), "has space 12345", "org:with:colons", "x@y.com-12345"]) {
      expect(() => assertLooksLikeCompanyId(bad)).toThrow();
    }
  });
});
