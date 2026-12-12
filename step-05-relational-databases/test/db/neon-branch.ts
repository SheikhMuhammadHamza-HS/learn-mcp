/**
 * Creates and deletes an ephemeral Neon branch (a child of this step's
 * step-05 branch) for one test run, so the migration tests exercise a real
 * Postgres engine without ever touching step-05 or dev. NEON_API_KEY and
 * NEON_PROJECT_ID come from .env.test, never .dev.vars — these are
 * test-harness-only credentials the Worker itself must never see (see
 * db-plan.md §5).
 */
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const NEON_API = "https://console.neon.tech/api/v2";
const PARENT_BRANCH_NAME = "step-05";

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
}

export async function createEphemeralBranch(): Promise<EphemeralBranch> {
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
  const databaseUrl = created.connection_uris?.[0]?.connection_uri;
  if (!databaseUrl) {
    throw new Error("Neon did not return a connection URI for the new branch.");
  }
  return { branchId: created.branch.id, databaseUrl };
}

export async function deleteEphemeralBranch(branchId: string): Promise<void> {
  const { apiKey, projectId } = requireConfig();
  await neonFetch(`/projects/${projectId}/branches/${branchId}`, apiKey, { method: "DELETE" });
}
