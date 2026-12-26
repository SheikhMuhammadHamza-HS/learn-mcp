/**
 * Creates and deletes an ephemeral Neon branch (a child of this step's
 * step-09 branch) for one test run, so the migration tests exercise a real
 * Postgres engine without ever touching step-09 or dev. NEON_API_KEY and
 * NEON_PROJECT_ID come from .env.test, never .dev.vars — these are
 * test-harness-only credentials the Worker itself must never see (see
 * db-plan.md §5).
 */
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const NEON_API = "https://console.neon.tech/api/v2";
const PARENT_BRANCH_NAME = "step-09";

function parseDotEnv(path: string): Record<string, string> {
  if (!existsSync(path)) return {};
  const vars: Record<string, string> = {};
  for (const line of readFileSync(path, "utf8").split("\n")) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq === -1) continue;
    vars[trimmed.slice(0, eq)] = trimmed.slice(eq + 1);
  }
  return vars;
}

function requireConfig(): { apiKey: string; projectId: string } {
  const fromFile = parseDotEnv(join(__dirname, "..", "..", ".env.test"));
  const apiKey = process.env.NEON_API_KEY ?? fromFile.NEON_API_KEY;
  const projectId = process.env.NEON_PROJECT_ID ?? fromFile.NEON_PROJECT_ID;
  if (!apiKey || !projectId) {
    throw new Error(
      "NEON_API_KEY and NEON_PROJECT_ID are required to run the db test suite. " +
        "Add them to .env.test (see .env.test.example).",
    );
  }
  return { apiKey, projectId };
}

async function neonFetch<T>(path: string, apiKey: string, init?: RequestInit): Promise<T> {
  const response = await fetch(`${NEON_API}${path}`, {
    ...init,
    headers: {
      ...(init?.headers ?? {}),
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
    },
  });
  if (!response.ok) {
    throw new Error(`Neon API ${path} failed: ${response.status} ${await response.text()}`);
  }
  return response.json() as Promise<T>;
}

async function findParentBranchId(apiKey: string, projectId: string): Promise<string> {
  const data = await neonFetch<{ branches: Array<{ id: string; name: string }> }>(
    `/projects/${projectId}/branches`,
    apiKey,
  );
  const parent = data.branches.find((branch) => branch.name === PARENT_BRANCH_NAME);
  if (!parent) {
    throw new Error(`No Neon branch named "${PARENT_BRANCH_NAME}" in project ${projectId}.`);
  }
  return parent.id;
}

export interface EphemeralBranch {
  branchId: string;
  databaseUrl: string;
  /** Only set when createEphemeralBranch was called with withConnector. */
  connectorDatabaseUrl?: string;
}

async function fetchDatabaseName(apiKey: string, projectId: string, branchId: string): Promise<string> {
  const { databases } = await neonFetch<{ databases: Array<{ name: string }> }>(
    `/projects/${projectId}/branches/${branchId}/databases`,
    apiKey,
  );
  const database = databases[0];
  if (!database) {
    throw new Error(`No database found on branch ${branchId}.`);
  }
  return database.name;
}

async function fetchConnectionUri(
  apiKey: string,
  projectId: string,
  branchId: string,
  roleName: string,
  databaseName: string,
): Promise<string> {
  const params = new URLSearchParams({
    branch_id: branchId,
    database_name: databaseName,
    role_name: roleName,
    pooled: "false",
  });
  const { uri } = await neonFetch<{ uri: string }>(`/projects/${projectId}/connection_uri?${params}`, apiKey);
  return uri;
}

/**
 * Neon only auto-includes a connection_uri in the branch-creation response
 * when the parent has exactly one role to guess from. Since step-06 also
 * carries the "connector" role (step 1's least-privilege role), every
 * ephemeral branch now inherits two roles, and the create call stops
 * returning connection_uris at all. Fall back to the dedicated
 * connection_uri endpoint, explicitly for the owner role (the one role
 * that isn't "connector"), which these tests have always used.
 */
async function fetchOwnerConnectionUri(apiKey: string, projectId: string, branchId: string): Promise<string> {
  const { roles } = await neonFetch<{ roles: Array<{ name: string }> }>(
    `/projects/${projectId}/branches/${branchId}/roles`,
    apiKey,
  );
  const owner = roles.find((role) => role.name !== "connector");
  if (!owner) {
    throw new Error(`No owner role found on branch ${branchId} (roles: ${roles.map((r) => r.name).join(", ")}).`);
  }
  const databaseName = await fetchDatabaseName(apiKey, projectId, branchId);
  return fetchConnectionUri(apiKey, projectId, branchId, owner.name, databaseName);
}

interface NeonOperation {
  id: string;
  status: string;
}

async function waitForOperations(apiKey: string, projectId: string, operations: NeonOperation[]): Promise<void> {
  for (const operation of operations) {
    let status = operation.status;
    let id = operation.id;
    while (status !== "finished") {
      if (status === "failed" || status === "error") {
        throw new Error(`Neon operation ${id} ${status}.`);
      }
      await new Promise((resolve) => setTimeout(resolve, 500));
      const fetched = await neonFetch<{ operation: NeonOperation }>(`/projects/${projectId}/operations/${id}`, apiKey);
      status = fetched.operation.status;
      id = fetched.operation.id;
    }
  }
}

/**
 * Branching copies the connector role itself (migration 0005 already
 * ran on step-06, this branch's parent), but Neon's control plane needs
 * to know a branch's own current password before it can hand out a
 * connection_uri for that role on it -- resetting it here, scoped to
 * just this one ephemeral branch, is the same documented
 * reset-password-then-connect pattern Section 1 used for step-06 and
 * step-06-dev (see NOTES.md), just run fresh for each test branch.
 */
async function resetConnectorPassword(apiKey: string, projectId: string, branchId: string): Promise<void> {
  const { operations } = await neonFetch<{ operations: NeonOperation[] }>(
    `/projects/${projectId}/branches/${branchId}/roles/connector/reset_password`,
    apiKey,
    { method: "POST" },
  );
  await waitForOperations(apiKey, projectId, operations);
}

export interface CreateEphemeralBranchOptions {
  /** Also resolve a usable connection string for the "connector" role
   * (migration 0005) on the new branch -- the real, least-privilege role
   * Hyperdrive connects as in production. Off by default: resetting its
   * password costs an extra Neon API round trip that most test files
   * (which only ever connect as the owner role) don't need. */
  withConnector?: boolean;
}

export async function createEphemeralBranch(options: CreateEphemeralBranchOptions = {}): Promise<EphemeralBranch> {
  const { apiKey, projectId } = requireConfig();
  const parentId = await findParentBranchId(apiKey, projectId);
  const name = `test-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const created = await neonFetch<{
    branch: { id: string };
    connection_uris?: Array<{ connection_uri: string }>;
  }>(`/projects/${projectId}/branches`, apiKey, {
    method: "POST",
    body: JSON.stringify({
      branch: { parent_id: parentId, name },
      endpoints: [{ type: "read_write" }],
    }),
  });
  const branchId = created.branch.id;
  const databaseUrl = created.connection_uris?.[0]?.connection_uri ?? (await fetchOwnerConnectionUri(apiKey, projectId, branchId));

  let connectorDatabaseUrl: string | undefined;
  if (options.withConnector) {
    await resetConnectorPassword(apiKey, projectId, branchId);
    const databaseName = await fetchDatabaseName(apiKey, projectId, branchId);
    connectorDatabaseUrl = await fetchConnectionUri(apiKey, projectId, branchId, "connector", databaseName);
  }

  return { branchId, databaseUrl, connectorDatabaseUrl };
}

export async function deleteEphemeralBranch(branchId: string): Promise<void> {
  const { apiKey, projectId } = requireConfig();
  await neonFetch(`/projects/${projectId}/branches/${branchId}`, apiKey, { method: "DELETE" });
}
