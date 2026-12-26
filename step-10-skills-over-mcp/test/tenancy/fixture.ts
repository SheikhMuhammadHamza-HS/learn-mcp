/**
 * The dedicated companies the cross-tenant suite uses. Plain constants and
 * no imports, so both the tests (Workers runtime) and
 * scripts/seed-tenancy-fixture.ts (plain Node) can read them.
 *
 * Why fixed ids: the tenants table is read-only for the connector role (a
 * Worker can never move a company to another database), so a test cannot
 * create a dedicated company itself. The owner script adds these rows once.
 * Each test file has its own company, so files that run side by side never
 * share rows in the dedicated database.
 */
export const DEDICATED_BINDING = "HYPERDRIVE_ENTERPRISE";

export const DEDICATED_FIXTURES = {
  isolation: "tenancy-test-dedicated-isolation",
  rowLevelSecurity: "tenancy-test-dedicated-rls",
  membership: "tenancy-test-dedicated-membership",
} as const;

export type DedicatedFixture = (typeof DEDICATED_FIXTURES)[keyof typeof DEDICATED_FIXTURES];
