import type { McpServer } from "@modelcontextprotocol/server";
import { SkillsExtension, skillEntry, type Skill, type SkillSource } from "@modelcontextprotocol/server/ext/skills";
import { getPlaybook } from "../playbook";
import type { TenantContext } from "../tenant";
import { PLAYBOOK_SKILL_NAME, renderPlaybookSkill } from "./company-playbook/render";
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
  // The same URI for every company: which company's playbook it serves is
  // decided by the verified token, never by anything in the URI or the
  // request. A company ID in the URI would be input a caller could change.
  [PLAYBOOK_SKILL_NAME]: `skill://${SKILL_PREFIX}/${PLAYBOOK_SKILL_NAME}/SKILL.md`,
} as const;

const PLAYBOOK_URI = SKILL_URIS[PLAYBOOK_SKILL_NAME];
const PLAYBOOK_ROOT = `skill://${SKILL_PREFIX}/${PLAYBOOK_SKILL_NAME}/`;

/**
 * Skill results go to one caller only. One extension serves every skill on a
 * server with one cache hint, and the per-company playbook must never sit in
 * a shared cache, so the whole catalog is private, the shared skill included. The short TTL lets a client pick up a changed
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
 * The caller's company-playbook skill, built now from its row in Neon, or
 * undefined when there is no caller or its company has no playbook. Read on
 * every call (list, get and read alike), never cached, so the digest a client
 * is given always matches the bytes it reads: when an admin changes the
 * playbook, the digest changes and the client asks for approval again.
 */
async function playbookFor(caller: TenantContext | undefined): Promise<{ entry: Skill; text: string } | undefined> {
  if (!caller) return undefined;
  const playbook = await getPlaybook(caller);
  if (!playbook) return undefined;
  const text = renderPlaybookSkill(playbook);
  const entry = await skillEntry(`${SKILL_PREFIX}/${PLAYBOOK_SKILL_NAME}`, { "SKILL.md": text });
  return { entry, text };
}

/**
 * Which skills a caller may see. Closed over `caller`, like every tool, so
 * one request's caller never reaches another's.
 *
 * - Shared skills hold no company data, so every caller gets them,
 *   including the unauthenticated probe instances createMcpHandler builds.
 * - The playbook is the caller's own company's only, from the tenant context
 *   of the verified token. Another company's playbook can't be named at all:
 *   the URI is the same for everyone and the company never comes from the
 *   request.
 */
function skillSourceFor(caller: TenantContext | undefined): SkillSource {
  return {
    async list() {
      const shared = await getSharedEntries();
      let playbook: Skill | undefined;
      try {
        playbook = (await playbookFor(caller))?.entry;
      } catch (error) {
        // The database is unreachable: still list the shared skills, so one
        // failing read doesn't hide every skill. get and read fail instead.
        console.error("company playbook lookup failed:", error);
      }
      return { skills: playbook ? [...shared, playbook] : [...shared] };
    },
    async get(uri) {
      if (uri === PLAYBOOK_URI) return (await playbookFor(caller))?.entry;
      return (await getSharedEntries()).find((skill) => skill.uri === uri);
    },
    async read(uri) {
      if (uri.startsWith(PLAYBOOK_ROOT)) {
        // The playbook has one file, SKILL.md; any other path is not served.
        if (uri !== PLAYBOOK_URI) return undefined;
        const playbook = await playbookFor(caller);
        return playbook ? { text: playbook.text, mimeType: "text/markdown" } : undefined;
      }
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
