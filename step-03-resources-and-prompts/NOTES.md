Live /mcp URL: https://learn-mcp-step-03.hamza-mcp.workers.dev/mcp

# Step 03: Resources and Prompts — notes

## What I built

- `step-02`'s notes server, copied into its own step (`learn-mcp-step-03`, own KV namespace), plus:
- Each note exposed as a resource, `note://{id}` (a `ResourceTemplate`). `resources/list` enumerates existing notes; `resources/templates/list` returns just the `note://{id}` pattern; `resources/read` returns the note's body text. A bad or unknown ID throws `ResourceNotFoundError`, using the same UUID check the tools already use.
- `create_note` and `delete_note` call `handler.notify.resourcesChanged()` after their KV write. I verified this with two terminals: `npm run dev` plus an open `subscriptions/listen` stream in one, and curl calls to `create_note` and `delete_note` in the other. Each call made `notifications/resources/list_changed` appear on the open stream, and a read-only call like `list_notes` sent nothing.

- One prompt, `summarize_notes`, with an optional `tag` argument. Notes have no `tag` field — `tag` is just folded into the prompt's message text, and the message explicitly tells the model to use `list_notes`, `get_note` and the `note://{id}` resources rather than inventing data.

## Why MCP prompts are rarely used today
 
 
**Who picks it.** Prompts are *user-controlled* (invoked via slash command or menu). Tools are *model-controlled*, resources are *app-controlled*. Autonomous loops like LangGraph, the OpenAI Agents SDK, and CrewAI have no human picker UI, so prompts end up with no consumer.
 
**When it loads.** Tool schemas load at session start, and the model can invoke them at any step. A prompt only runs when the user explicitly triggers `prompts/get`. In an agent loop, that trigger never fires.
 
**Who supports it.** Claude Desktop and a few IDE clients (Cursor, Zed) surface prompts. Most other clients implement only `tools/*`. Server authors build for the lowest common denominator, creating a chicken-and-egg problem.
 
**What replaces it.** Anything a prompt template does can be done by a tool that returns instructions or a structured payload. Tools get auto-discovery and auto-invocation for free, so there is little incentive to take on the extra spec surface.
 
**Where the logic lives.** Prompt composition happens in the orchestration layer (graph state, memory, RAG context). Teams keep prompts in their own repo with versioning, evals, and tracing (LangSmith, Langfuse), not on a remote server they don't control.
 
**Operational gaps.** The spec has no versioning or rollback semantics. Observability and evals aren't tied to the prompt artifact. Injecting server-authored messages into context is a prompt-injection vector, so hosts are wary of auto-surfacing them.
 
**Where it still fits.** Human-in-the-loop clients with slash-command UX, and org-wide standardized workflows (code review, incident triage, release notes). Even in that niche, Agent Skills are now a stronger competitor (progressive disclosure, file-based distribution).
 
**Bottom line.** Prompts are a good primitive for the wrong layer. Until hosts consistently expose them as first-class UX and the spec adds versioning and provenance, tools plus client-side prompt management will keep winning.



## Tool, resource or prompt?

Going feature by feature, against the spec's own test — *who decides to use it* — not what it happens to return:

- **`list_notes` — tool.** The model calls this on its own, mid-conversation, to find out what notes exist before deciding whether to call `get_note` or `delete_note`. That's a model-controlled decision in the middle of reasoning, so it's a tool, not a resource, even though all it does is read.
- **`get_note` — tool.** Same reasoning: the model decides it needs one note's full text and fetches it by ID itself. This overlaps with reading the `note://{id}` resource below, and that overlap is intentional, not a mislabel — see "What I'd move" below.
- **`create_note` — tool.** Writes data and has a side effect the model chooses to trigger ("the user asked me to save this, so I'll call create_note"). Actions with side effects are always model-controlled tools, never resources or prompts.
- **`delete_note` — tool.** Same as `create_note`: a side-effecting action the model decides to perform, correctly marked `destructiveHint: true` so a host can ask the user to confirm first.
- **`note://{id}` (the resource template) — resource.** Nothing about reading a note's body is a decision the model makes mid-reasoning; it's the *host* that decides whether to pull a note into context — the user attaching one from a picker, or the host auto-including one it already has open. That's exactly the application-driven control the spec describes for resources, and it's why `resources/list` (enumeration) and `resources/read` (one note's body) exist as protocol methods separate from any tool call.
- **`summarize_notes` — prompt.** The user picks "summarize my notes" from a menu; the model doesn't decide on its own to run a full summarization pass. That's the spec's definition of a prompt almost exactly — *who triggers it*, not who wrote the message template inside it.

### What I'd move

Nothing needs to move — the two overlaps above are deliberate, not mistakes:

- **`list_notes` (tool) vs. the resource template's `list` callback (`resources/list`).** Both enumerate the same notes through `readAllNoteSummaries()`, but for different controllers: the tool lets the *model* ask "what notes exist?" as a reasoning step; `resources/list` lets the *host* build a picker UI without the model being involved at all. A host that only implements `tools/*` (some clients may not show resources; see "Testing in Claude and ChatGPT" below for what I saw) still gets note discovery through `list_notes`; a host that implements resources gets a second, model-independent path to the same data. Collapsing one into the other would break whichever client doesn't speak that primitive.
- **`get_note` (tool) vs. `note://{id}` (resource).** Same logic: `get_note` is the fallback for a client (or a model turn) that never attaches the resource, and the resource is the fallback for a host that wants to bring a note into context without a tool round-trip. Both are cheap to keep, and dropping either one narrows which clients the server works in — which matters here because the target list is claude.ai, Claude Desktop, *and* ChatGPT (as a custom MCP server), and resource support across those isn't uniform.
- **`summarize_notes` (prompt) — could become a skill instead, in a production server.** The "Why MCP prompts are rarely used today" section above argues prompts lose to tools-plus-orchestration and, where a human still picks from a menu, may lose to Agent Skills (step 10). A skill is different: the model picks it, not the user, and I expect it to work in more clients than prompts do, including ones that don't implement `prompts/get` (I will check this in step 10, because client support for skills over MCP is still rolling out). If this were Stockroom's real sales assistant rather than a teaching step, `summarize_notes` is exactly the kind of thing I'd rebuild as a skill. It stays a prompt here only because this step exists specifically to teach the prompt primitive before step 10 introduces skills — not because it's the best primitive for the job.

## Testing in Claude and ChatGPT

The server is deployed as `learn-mcp-step-03` and added as a connector in both clients. Screenshots: `claude.png`, `claude-2.png`, `chatgpt.png`, `chatgpt-2.png`.

- **Claude:** I saw the tools, the resources and the prompt all work in Claude. I attached a note as a resource and ran the `summarize_notes` prompt in Claude, and both worked. The tools worked too. It created a note with `create_note`, and it answered "What does second note say" by calling `list_notes` and then `get_note`. The `summarize_notes` prompt showed up in the Plugins menu as "Summarize my notes". When I ran it, Claude attached it to my message as a text file (`summarize_notes_text`) instead of running a summary by itself. Claude read the instructions in that file, but it only did what my own message asked ("List my notes"), and offered to run the summary if I wanted it. So the prompt reaches the model as plain text that the user sends, which fits "a prompt is picked by the user".
- **ChatGPT:** I saw the tools, the resources and the prompt all work in ChatGPT too. It used the tools (`list_notes`, `get_note`) and showed my notes in a "Saved notes display" card. I attached a note as a resource and ran the `summarize_notes` prompt in ChatGPT, and both worked, so the same server and the same note data are reachable through all three primitives there.
- **MCP Inspector (live URL):** the Resources tab listed the notes as `note://<id>` and read one back as `text/plain`. The Templates list showed the single `note://{id}` pattern. This is my proof that the resource works on the deployed server (screenshot in this folder).

Practice: 1 D, 2 A, 3 B, 4 C, 5 D, 6 A, 7 B, 8 C, 9 D, 10 B, 11 C, 12 B, 13 A, 14 D, 15 A

## Reflection

- **What I learned:** An MCP server has three primitives, and the question that tells them apart is who decides to use it: the model picks a tool, the app or user picks a resource, and the user picks a prompt. I also learned that a client may not show every primitive, so a server should keep a tool path to the same data I also learned that a client may not show every primitive.
- **What was hard and how I got past it:** Testing the list-changed notification. In PowerShell `curl` is not real curl, so I had to use `curl.exe` or Git Bash, and `subscriptions/listen` needed extra headers that the spec page does not show. I got past it by running two terminals, one holding the stream open and one creating notes, and watching the notification arrive.
- **What I will learn next on my own:** I want to understand how sign-in works in step 4 (Better Auth), and how a server knows which company a user belongs to, because today anyone with the URL can read my notes.
## Run it

npm install, npm run dev, npm test, npm run typecheck. Deployed with `npm run deploy` to the URL on the first line.
