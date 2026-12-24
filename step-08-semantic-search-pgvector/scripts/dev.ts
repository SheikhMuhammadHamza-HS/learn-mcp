/**
 * Runs `wrangler dev`, after loading .dev.vars into this process's own
 * environment first. Ordinary bindings (vars, D1, Hyperdrive's own id)
 * come from wrangler.jsonc/.dev.vars the normal way, but Hyperdrive's
 * *local-development* connection string is read differently: Miniflare
 * checks CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_<BINDING> straight
 * off process.env before it even builds the worker's bindings (see
 * Cloudflare's Hyperdrive local-development docs, which show it as a
 * shell export) — .dev.vars alone isn't read in time for that one check.
 * This script is the one place that gap is bridged, so `npm run dev`
 * still "just works" with everything kept in .dev.vars.
 */
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";

const __dirname = dirname(fileURLToPath(import.meta.url));
const devVarsPath = join(__dirname, "..", ".dev.vars");

if (existsSync(devVarsPath)) {
  for (const line of readFileSync(devVarsPath, "utf8").split("\n")) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq === -1) continue;
    const key = trimmed.slice(0, eq);
    // Only the Hyperdrive local-connection-string keys need to become
    // real process env vars; everything else in .dev.vars keeps flowing
    // through wrangler's normal binding mechanism.
    if (key.startsWith("CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_") && !(key in process.env)) {
      process.env[key] = trimmed.slice(eq + 1);
    }
  }
}

const child = spawn("npx", ["wrangler", "dev"], { stdio: "inherit", env: process.env, shell: true });
child.on("exit", (code) => {
  process.exitCode = code ?? 1;
});
