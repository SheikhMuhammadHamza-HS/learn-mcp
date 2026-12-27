import { describe, expect, it } from "vitest";
import { SKILLS_EXTENSION_ID } from "@modelcontextprotocol/client/ext/skills";
import { SHARED_SKILL_FILES, SKILL_URIS, SKILLS_CACHE_HINT } from "../src/skills";
// Vite's ?raw reads the file from disk itself, without wrangler's Text rule:
// the reference the Worker's own import is checked against.
import monthlySalesReviewOnDisk from "../src/skills/monthly-sales-review/SKILL.md?raw";
import { createSecondTestAccount, readResource, withSkills } from "./helpers";

const REVIEW_URI = SKILL_URIS["monthly-sales-review"];

describe("skills over MCP", () => {
  it("the Worker's SKILL.md import (wrangler's Text rule, here through Vitest) gives the file's exact text", () => {
    const imported = SHARED_SKILL_FILES["monthly-sales-review"]["SKILL.md"];
    expect(typeof imported).toBe("string");
    expect(imported).toBe(monthlySalesReviewOnDisk);
    expect(imported).toMatch(/^---\r?\nname: monthly-sales-review\r?\n/);
  });

  it("declares the extension and lists the shared skill, cached privately", async () => {
    const listing = await withSkills(async (skills) => {
      expect(skills.supported).toBe(true);
      return skills.list();
    });
    const review = listing.skills.find((s) => s.uri === REVIEW_URI);
    expect(review, "monthly-sales-review is listed").toBeDefined();
    expect(review?.frontmatter.name).toBe("monthly-sales-review");
    expect(review?.frontmatter.description.length).toBeGreaterThan(0);
    expect((review?.frontmatter.metadata as Record<string, string> | undefined)?.version).toBe("1.1.0");
    expect(listing.cacheScope).toBe(SKILLS_CACHE_HINT.cacheScope);
    expect(listing.ttlMs).toBe(SKILLS_CACHE_HINT.ttlMs);
    expect(SKILLS_EXTENSION_ID).toBe("io.modelcontextprotocol/skills");
  });

  it("a client still on the 2025-11-25 handshake gets the same skill, without the caching fields that revision lacks", async () => {
    const listing = await withSkills((skills) => skills.list(), undefined, "2025-11-25");
    expect(listing.skills.map((s) => s.uri)).toContain(REVIEW_URI);
    expect(listing.cacheScope).toBeUndefined();
  });

  it("skills/get returns the same entry, and refuses a skill the server doesn't serve", async () => {
    await withSkills(async (skills) => {
      const { skills: listed } = await skills.list();
      const fromList = listed.find((s) => s.uri === REVIEW_URI);
      const got = await skills.get(REVIEW_URI);
      expect(got.skill).toEqual(fromList);
      expect(got.cacheScope).toBe("private");
      await expect(skills.get("skill://stockroom/no-such-skill/SKILL.md")).rejects.toThrow();
    });
  });

  it("SKILL.md reads back through resources/read and matches its published size and digest", async () => {
    await withSkills(async (skills) => {
      const { skill } = await skills.get(REVIEW_URI);
      // read() throws a SkillVerificationError if the bytes don't match the
      // entry's digest or size, or the frontmatter differs from the entry.
      const file = await skills.read(skill);
      expect(file.verified).toBe(true);
      expect(file.text).toBe(monthlySalesReviewOnDisk);
      expect(file.mimeType).toBe("text/markdown");
      expect(file.body).toContain("get_sales_summary");
      expect(file.body).toContain("list_orders");
    });
  });

  it("a plain resources/read of the skill file works too", async () => {
    const result = await readResource(REVIEW_URI);
    const first = result.contents[0];
    expect(first?.mimeType).toBe("text/markdown");
    expect(first && "text" in first ? first.text : undefined).toBe(monthlySalesReviewOnDisk);
  });

  it("the shared skill holds no company data: two companies get the same entry and bytes", async () => {
    const other = await createSecondTestAccount();
    const mine = await withSkills((skills) => skills.get(REVIEW_URI));
    const theirs = await withSkills((skills) => skills.get(REVIEW_URI), other.token);
    expect(theirs.skill).toEqual(mine.skill);
  });
});
