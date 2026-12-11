# Bad tool vs. good tool: `doNote` vs. `delete_note`

`doNote` (in [`src/bad-tool-example.ts`](src/bad-tool-example.ts), never registered on the live server) is a deliberately bad twin of `delete_note` (in [`src/index.ts`](src/index.ts)). Same job — remove a note — built the opposite way.

| | `doNote` (bad) | `delete_note` (good) |
|---|---|---|
| **Name** | Vague. Could mean anything — add a note, edit one, open one. | A verb and an object. Says exactly what it does. |
| **Description** | None. | States what it does, that it can't be undone, and what to check first. |
| **Input schema** | `note: z.string()` — any string, any length. Could be an ID, a title, or garbage. | `id` validated against a UUID shape, with a `.describe()` pointing at where to get one. |
| **Annotations** | None. | `destructiveHint: true`, so the host can warn the user before calling it. |
| **Return value** | `"ok"` — a bare string, no identifier. | Structured content with the deleted note's `id` and `title`, plus a short text summary. |
| **Not-found behavior** | Silent. Workers KV's `delete()` on a key that was never there still succeeds, so `doNote` returns the same `"ok"` whether or not anything was removed. | Checked first: an unknown ID returns `isError: true` with a hint to call `list_notes`. |

## Why `delete_note` gets called correctly more often

The model never reads the server's code — only the tool's name, description, schema and annotations decide whether it gets called, and with what arguments. Every row above is something `doNote` is missing, and each one is a different way for a call to go wrong:

- **No description** means the model has to guess when `doNote` applies, from the name alone — or it may never associate it with "delete a note" at all, and either skip it or call it for the wrong reason.
- **A loose schema** lets a wrong value (a title instead of an ID, a typo, an empty string) reach the handler instead of being rejected up front with a message the model could act on.
- **No `destructiveHint`** removes the host's main signal for showing a confirmation dialog before an irreversible action — exactly the "wrong note deleted in front of a customer" risk Stockroom is worried about.
- **A bare `"ok"` with no identifier** gives the model nothing to tell the user ("deleted *what*, exactly?"), and nothing to check the call actually did what was intended.
- **No not-found check** means a bad ID silently "succeeds," so a mistake (or a hallucinated ID) looks identical to a correct call.

`delete_note` closes every one of these gaps, so the model picks it for the right reason, with the right argument, and the host can protect the user from the one thing that can't be undone.
