import { describe, expect, it } from "vitest";
import { hyperdriveFor } from "../src/db";

// hyperdriveFor is the tenant router's one decision: which Hyperdrive
// connection a company's queries use. These tests pass fake bindings, so
// they touch no database.
const shared = { connectionString: "postgres://shared" };
const enterprise = { connectionString: "postgres://enterprise" };
const bindings = { HYPERDRIVE: shared, HYPERDRIVE_ENTERPRISE: enterprise, AUTH_DB: { prepare: () => null } };

const sharedTenant = { orgId: "o1", tier: "shared" as const, databaseBinding: null };
const dedicatedTenant = { orgId: "o2", tier: "dedicated" as const, databaseBinding: "HYPERDRIVE_ENTERPRISE" };

describe("tenant router", () => {
  it("sends a shared-tier company to the shared Hyperdrive config", () => {
    expect(hyperdriveFor(sharedTenant, bindings)).toBe(shared);
  });

  it("sends a dedicated company to its own Hyperdrive config", () => {
    expect(hyperdriveFor(dedicatedTenant, bindings)).toBe(enterprise);
  });

  it("ignores a stray binding name on a shared-tier company", () => {
    expect(hyperdriveFor({ ...sharedTenant, databaseBinding: "HYPERDRIVE_ENTERPRISE" }, bindings)).toBe(shared);
  });

  it("fails, and never falls back to shared, when a dedicated company's binding is missing", () => {
    expect(() => hyperdriveFor({ ...dedicatedTenant, databaseBinding: "HYPERDRIVE_GONE" }, bindings)).toThrow();
    expect(() => hyperdriveFor({ ...dedicatedTenant, databaseBinding: null }, bindings)).toThrow();
  });

  it("refuses a binding name that is not a Hyperdrive name", () => {
    for (const name of ["AUTH_DB", "HYPERDRIVE", "hyperdrive_enterprise", "HYPERDRIVE_X; DROP", "__proto__", ""]) {
      expect(() => hyperdriveFor({ ...dedicatedTenant, databaseBinding: name }, bindings), name).toThrow();
    }
  });

  it("refuses a binding that is not a Hyperdrive object", () => {
    const odd = { ...bindings, HYPERDRIVE_ODD: "a string" };
    expect(() => hyperdriveFor({ ...dedicatedTenant, databaseBinding: "HYPERDRIVE_ODD" }, odd)).toThrow();
  });

  it("fails when the shared binding itself is missing", () => {
    expect(() => hyperdriveFor(sharedTenant, {})).toThrow();
  });
});
