Live /mcp URL: https://learn-mcp-step-02.hamza-mcp.workers.dev/mcp

# Step 02: Tool Design — notes

## What I built
- A notes toolset: list_notes, get_note, create_note, delete_note
- Notes are stored in Workers KV (binding NOTES), not in memory
- Works in Claude and ChatGPT

## Choices I made
- list_notes returns summaries only (no body); get_note returns the full text
- id is validated as a UUID; title max 200, body max 10,000 characters
- delete_note has destructiveHint: true; list/get have readOnlyHint: true
- Errors return isError: true with a hint to use list_notes
- Bad vs good tool comparison: see tool-design-comparison.md

## Run it
npm install, npm run dev, npm test, npm run deploy

## Practice questions
Practice: 1B,2A,3C,4D,5A,6B,7D,8A,9C,10D,11A,12C,13D,14C,15B

## Step 02 Reflection
### What I learned
- A tool's name, description and schema are what the model reads to choose a tool, so they work like a prompt. A bad tool like doNote (vague name, loose schema, no annotations) gets called wrongly far more often than delete_note.
- A Worker can run in many copies, so notes cannot live in memory. I stored them in Workers KV so every copy sees the same data.
- Tight Zod schemas (UUID id, title and body limits) reject bad input early, and errors that say what to do next (use list_notes) are easier for the model to recover from.
- Annotations like destructiveHint and readOnlyHint tell the host which tools are safe and which need a confirmation.

### What was hard
- In ChatGPT I thought the tool was not being called, because the answer only said "Created sales follow-up note". I checked the KV namespace with wrangler and found my notes there, so the tool had run. The tool name is hidden inside "Worked for a few seconds" until I expand it.
- Sending the same prompt twice created duplicate notes, because create_note does not check for an existing title.
- Step 01's connector was still connected, so I had to add step 02 as a new connector with its own URL.

### What I will learn next
- How to add resources and prompts, the other two MCP primitives (Step 03).
- How to stop duplicate notes, and how to test tool selection more carefully in Claude and ChatGPT.
