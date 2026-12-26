import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// Plain Node, reads source text only: no database, no network.
const __dirname = dirname(fileURLToPath(import.meta.url));
const source = readFileSync(join(__dirname, "..", "..", "src", "index.ts"), "utf8");

// Everything between createServer and extractCaller is tool code. The
// request entry point after it may carry the tier through to the router.
const toolCode = source.slice(source.indexOf("function createServer"), source.indexOf("function extractCaller"));

describe("tool code does not know which tier a company is on", () => {
  it("found the tool code to check", () => {
    expect(toolCode.length).toBeGreaterThan(1000);
    expect(toolCode).toContain("registerTool");
  });

  it("never mentions the tier, a database binding or Hyperdrive", () => {
    expect(toolCode).not.toMatch(/\.tier\b|tier:|databaseBinding|HYPERDRIVE|hyperdrive/i);
  });

  it("reaches company data only through forTenant", () => {
    // withDb is allowed once: compare_designs' read of the shared teaching table.
    expect(toolCode.match(/withDb\(/g)?.length).toBe(1);
    expect(toolCode).toContain("runFlatQuestion");
    expect(toolCode).not.toMatch(/new Client\(|env\.HYPERDRIVE/);
  });
});
