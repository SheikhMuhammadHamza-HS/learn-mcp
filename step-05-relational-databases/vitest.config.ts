import { defineConfig } from "vitest/config";
import { cloudflareTest } from "@cloudflare/vitest-plugin";

export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./wrangler.jsonc" },
    }),
  ],
  test: {
    // test/db/**/*.test.ts runs separately, in plain Node, via
    // vitest.db.config.ts — see that file's comment for why.
    exclude: ["**/node_modules/**", "**/dist/**", "test/db/**"],
    // db-smoke.test.ts makes a real network round trip to Neon; the
    // default 5s is occasionally too tight for that one connection.
    testTimeout: 15_000,
  },
});
