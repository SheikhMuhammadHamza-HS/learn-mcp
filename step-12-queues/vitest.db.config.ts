import { defineConfig } from "vitest/config";

// Migration-runner / raw-SQL tests only: plain Node + pg against a real,
// ephemeral Neon branch (see test/db/neon-branch.ts). Nothing here is
// Workers-specific, so it runs outside the @cloudflare/vitest-plugin pool
// in vitest.config.ts, which every tool-level test file stays in.
export default defineConfig({
  test: {
    // test/node/** also runs here: plain Node tests that need no Worker
    // runtime, such as building the bundle with wrangler.
    include: ["test/db/**/*.test.ts", "test/node/**/*.test.ts"],
    // Every test here makes real network round trips to Neon (branch
    // creation, connect, migrate, query) — the default 5s is too tight.
    testTimeout: 30_000,
    hookTimeout: 30_000,
    // Each database test file creates its own temporary Neon branch, so
    // running files in parallel can go over the free plan's 10-branch limit.
    fileParallelism: false,
  },
});
