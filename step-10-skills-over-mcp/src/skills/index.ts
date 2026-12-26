import type { McpServer } from "@modelcontextprotocol/server";
import { SkillsExtension, skillEntry, type Skill, type SkillSource } from "@modelcontextprotocol/server/ext/skills";
import type { TenantContext } from "../tenant";
import monthlySalesReviewMd from "./monthly-sales-review/SKILL.md";

/**
 * Skills over MCP (io.modelcontextprotocol/skills).
 *
 * Each skill lives in its own folder here, next to the tools it uses, as
 * src/skills/<name>/SKILL.md. The folder name must equal the skill's `name`
 * (the spec requires the last URI segment to match it), so the version is
 * not in the path: it is `metadata.version` in the frontmatter, and git keeps
 * the history. The extension has no version field of its own; a client sees
 * a change through the file digests, which change with the bytes.
 */

/** Every skill URI starts with skill://stockroom/. */
export const SKILL_PREFIX = "stockroom";

/** The text of each shared skill's files, keyed by path inside the skill folder. */
export const SHARED_SKILL_FILES = {
  "monthly-sales-review": { "SKILL.md": monthlySalesReviewMd },
} as const satisfies Record<string, Record<string, string>>;

export const SKILL_URIS = {
  "monthly-sales-review": `skill://${SKILL_PREFIX}/monthly-sales-review/SKILL.md`,
} as const satisfies Record<keyof typeof SHARED_SKILL_FILES, string>;

/**
 * Skill results go to one caller only. Today every skill is shared, but one
 * extension serves every skill on a server with one cache hint, and the
 * per-company playbook (next prompt) must never sit in a shared cache, so the
 * whole catalog is private. The short TTL lets a client pick up a changed
 * skill within a minute.
 */
export const SKILLS_CACHE_HINT = { ttlMs: 60_000, cacheScope: "private" } as const;

// The shared entries depend only on the files bundled into this Worker, never
// on a request or a caller, so they are computed once per isolate and reused.
// That is not per-request state: every request would compute the same value.
let sharedEntries: Promise<Skill[]> | undefined;

function getSharedEntries(): Promise<Skill[]> {
  sharedEntries ??= Promise.all(
    Object.entries(SHARED_SKILL_FILES).map(([name, files]) => skillEntry(`${SKILL_PREFIX}/${name}`, files)),
  );
  return sharedEntries;
}

/** The skill file at `uri`, if one of the shared skills serves it. */
function sharedFileAt(uri: string): string | undefined {
  for (const [name, files] of Object.entries(SHARED_SKILL_FILES)) {
    const root = `skill://${SKILL_PREFIX}/${name}/`;
    if (!uri.startsWith(root)) continue;
    const path = uri.slice(root.length);
    return (files as Record<string, string>)[path];
  }
  return undefined;
}

/**
 * Which skills a caller may see. Closed over `caller`, like every tool, so
 * one request's caller never reaches another's. Shared skills hold no
 * company data, so every caller gets them, including the unauthenticated
 * probe instances createMcpHandler builds. `caller` is unused until the
 * per-company playbook is added.
 */
function skillSourceFor(_caller: TenantContext | undefined): SkillSource {
  return {
    async list() {
      return { skills: [...(await getSharedEntries())] };
    },
    async get(uri) {
      return (await getSharedEntries()).find((skill) => skill.uri === uri);
    },
    async read(uri) {
      const text = sharedFileAt(uri);
      return text === undefined ? undefined : { text, mimeType: "text/markdown" };
    },
  };
}

/**
 * Serves the skills on this request's server. Must run before the server
 * connects; createServer builds a fresh server per request, so each one gets
 * its own extension instance bound to its own caller.
 */
export function registerSkills(server: McpServer, caller: TenantContext | undefined): void {
  new SkillsExtension({ source: skillSourceFor(caller), cacheHint: SKILLS_CACHE_HINT }).attach(server);
}
