import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";
import { cloudflareTest } from "@cloudflare/vitest-plugin";

// Same gap as scripts/dev.ts: the vitest-plugin's own Hyperdrive check
// reads CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_<BINDING> straight
// off process.env before it builds the pool worker's bindings, which
// .dev.vars alone doesn't reach in time. Load it here so `.dev.vars`
// stays the one place it's kept.
const __dirname = dirname(fileURLToPath(import.meta.url));
const devVarsPath = join(__dirname, ".dev.vars");
if (existsSync(devVarsPath)) {
  for (const line of readFileSync(devVarsPath, "utf8").split("\n")) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq === -1) continue;
    const key = trimmed.slice(0, eq);
    if (key.startsWith("CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_") && !(key in process.env)) {
      process.env[key] = trimmed.slice(eq + 1);
    }
  }
}

export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./wrangler.jsonc" },
      // No remote bindings (Workers AI is one): tests and CI need no
      // network to Cloudflare and no login. Embeddings come from the
      // deterministic test embedder instead, selected below.
      remoteBindings: false,
      miniflare: {
        bindings: { EMBEDDINGS: "test" },
      },
    }),
  ],
  test: {
    // test/db/** and test/node/** run separately, in plain Node, via
    // vitest.db.config.ts — see that file's comment for why.
    exclude: ["**/node_modules/**", "**/dist/**", "test/db/**", "test/node/**"],
    // Every /mcp request now makes its own round trips to Neon (the
    // tenants lookup, then the tool's own query), and a test that calls
    // several tools in a row adds them up. Run from a laptop far from the
    // Neon region that is slow, so the old 15s was too tight.
    testTimeout: 45_000,
  },
});
