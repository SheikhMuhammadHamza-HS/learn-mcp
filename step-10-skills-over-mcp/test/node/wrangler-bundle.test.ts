import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";

// Builds the Worker the way `npm run deploy` does, but with --dry-run, so
// nothing is uploaded and no Cloudflare login is needed. It proves that
// wrangler's own bundler (not only Vitest) turns src/skills/**/SKILL.md into
// a text module with the file's exact bytes, which is what the deployed
// Worker serves and computes its digests from.
const stepDir = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const skillPath = join(stepDir, "src", "skills", "monthly-sales-review", "SKILL.md");
const outDir = mkdtempSync(join(tmpdir(), "step-10-bundle-"));

afterAll(() => rmSync(outDir, { recursive: true, force: true }));

describe("wrangler bundle", () => {
  it("bundles SKILL.md as a text module with the file's exact bytes", () => {
    const wrangler = join(stepDir, "node_modules", "wrangler", "bin", "wrangler.js");
    execFileSync(process.execPath, [wrangler, "deploy", "--dry-run", "--outdir", outDir], {
      cwd: stepDir,
      env: { ...process.env, WRANGLER_HIDE_BANNER: "true", CI: "true" },
      stdio: "pipe",
    });

    const onDisk = readFileSync(skillPath);
    const files = readdirSync(outDir, { recursive: true, withFileTypes: true }).filter((f) => f.isFile());
    // The Text rule makes the file its own module beside index.js.
    const module = files.find((f) => f.name.endsWith("SKILL.md"));
    expect(module, "a SKILL.md module in the bundle").toBeDefined();
    const bundled = readFileSync(join(module!.parentPath, module!.name));
    expect(bundled.equals(onDisk)).toBe(true);

    // And the Worker's code imports that module rather than leaving the
    // import unresolved.
    const entry = readFileSync(join(outDir, "index.js"), "utf8");
    expect(entry).toContain(module!.name);
  }, 120_000);
});
