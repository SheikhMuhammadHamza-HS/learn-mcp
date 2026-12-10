Live /mcp URL: https://learn-mcp-step-01.hamza-mcp.workers.dev/mcp

# Step 01: Hello World — notes

## What this is

A minimal remote MCP server on Cloudflare Workers, serving Streamable HTTP at `/mcp`. Built with Cloudflare's stateless `createMcpHandler` (`agents/mcp/server`) and MCP SDK v2 (`@modelcontextprotocol/server`), never the deprecated `McpAgent` class. The handler is created once, at module level; its factory builds a fresh `McpServer` per request, so nothing request-specific is ever shared between callers.

Two tools: `greet` (required `name` → a short greeting) and `get_time` (optional IANA `timezone` → the current time, defaulting to UTC).

## Run it locally

```
npm install
npm run dev
```

This starts `wrangler dev` and serves `/mcp` locally (the URL it prints, typically `http://localhost:8787/mcp`).

To try it, open the MCP Inspector against that URL, or use its CLI mode:

```
npx @modelcontextprotocol/inspector --cli http://localhost:8787/mcp --method tools/list
npx @modelcontextprotocol/inspector --cli http://localhost:8787/mcp --method tools/call --tool-name greet --tool-arg name=Ada
```

## Test it

```
npm test
```

Runs Vitest with `@cloudflare/vitest-plugin`, so the one test (`test/greet-concurrency.test.ts`) runs inside the real Workers runtime, not plain Node. It opens 20 real MCP clients against the Worker's own `fetch` handler concurrently, each calling `greet` with a different name, and checks every response carries its own caller's name — proof that the per-request `McpServer` factory keeps concurrent requests isolated.

```
npm run typecheck
```

Regenerates `worker-configuration.d.ts` (`wrangler types`), then type-checks `src/`, `test/` and `vitest.config.ts` with `tsc --noEmit`.

## Deploy it

```
npm run deploy
```

Runs `wrangler deploy`, which bundles `src/index.ts` with esbuild and publishes it as the Worker `learn-mcp-step-01`.

**First deploy on a fresh Cloudflare account:** you need a `workers.dev` subdomain registered before anything can publish there. If `wrangler deploy` stops with "Could not automatically register... as your workers.dev subdomain", open the dashboard link it prints and pick one — a one-time, account-level choice that applies to every Worker you deploy afterwards.


## Dependencies

Everything is pinned to an exact version (no `^` ranges) — see `package.json`. `@modelcontextprotocol/client` is a devDependency used only by the test, pinned to the same `2.4.0` version `agents@0.35.1` lists as its peer for `@modelcontextprotocol/server`.

---

## Practice questions

Practice: 1 B, 2 D, 3 A, 4 C, 5 A, 6 C, 7 B, 8 D, 9 B, 10 C, 11 D, 12 C, 13 A, 14 A, 15 D

## Step 01 Reflection: Hello World Remote mcp server

### what i built
- A first remote mcp server running on Cloudflare workers.
- It has two tools, greet and get_time, and it connected and worked in both Claude and ChatGPT.


### What was hard
- workers.dev subdomain return 404: I ran npm run deploy manually in the terminal, and Wrangler prompted me to enter a subdomain
- get_time returned an error because I entered the entire question in the timezone field
- I understood that the field needs an IANA name like Asia/Karachi, and the model fills it in when it calls the tool.


### What I will learn next
- How to design better tools: input validation, clear errors, and good descriptions (Step 02).

### What I learned
- A remote MCP server is a normal HTTPS endpoint, so any client can use it without installing code locally.
- Cloudflare Workers gives a deploy-in-seconds, no-server-management setup, which suits small MCP servers.
- Tool descriptions matter: the model picks tools from the description, so it needs to be clear and specific.
- Planning first, then approving each action, kept me in control of what ran on my machine.
