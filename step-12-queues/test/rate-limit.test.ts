import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { userStateFor, WRITE_LIMIT, WRITE_WINDOW_MS, type UserStateOwner } from "../src/user-state";
import { callTool, createSecondTestAccount, getCachedAccountIds, listTools } from "./helpers";

let ownerCount = 0;
/** A fresh user in a fresh company, so every test gets its own empty object. */
function newOwner(): UserStateOwner {
  ownerCount += 1;
  return { orgId: `org-limit-${ownerCount}`, userId: `user-${ownerCount}` };
}

const T0 = 1_800_000_000_000;

describe("takeWriteSlot (the UserState object alone, no database)", () => {
  it("allows 20 calls in a minute and refuses the 21st, saying when to retry", async () => {
    const owner = newOwner();
    const state = userStateFor(owner);
    for (let i = 0; i < WRITE_LIMIT; i += 1) {
      // One call a second, from T0 to T0 + 19 s.
      expect(await state.takeWriteSlot(owner, T0 + i * 1000)).toEqual({ allowed: true, remaining: WRITE_LIMIT - i - 1 });
    }
    // At T0 + 30 s the oldest call (T0) leaves the window at T0 + 60 s: 30 s to wait.
    expect(await state.takeWriteSlot(owner, T0 + 30_000)).toEqual({
      allowed: false,
      retryAfterSeconds: 30,
      retryAt: T0 + WRITE_WINDOW_MS,
    });
  });

  it("frees one slot as each old call leaves the window, and never says to wait 0 seconds", async () => {
    const owner = newOwner();
    const state = userStateFor(owner);
    for (let i = 0; i < WRITE_LIMIT; i += 1) await state.takeWriteSlot(owner, T0);
    const almost = await state.takeWriteSlot(owner, T0 + WRITE_WINDOW_MS - 1);
    expect(almost).toMatchObject({ allowed: false, retryAfterSeconds: 1 });
    expect(await state.takeWriteSlot(owner, T0 + WRITE_WINDOW_MS)).toMatchObject({ allowed: true });
  });

  it("refused calls don't count, and it deletes calls older than the window itself", async () => {
    const owner = newOwner();
    const state = userStateFor(owner);
    for (let i = 0; i < WRITE_LIMIT + 5; i += 1) await state.takeWriteSlot(owner, T0);
    const stored = () =>
      runInDurableObject(state, (_instance, ctx) =>
        ctx.storage.sql.exec<{ n: number }>("select count(*) as n from write_calls").one().n,
      );
    expect(await stored()).toBe(WRITE_LIMIT);
    // Two minutes later, with no alarm involved: the old rows are gone.
    expect(await state.takeWriteSlot(owner, T0 + 2 * WRITE_WINDOW_MS)).toMatchObject({ allowed: true });
    expect(await stored()).toBe(1);
  });

  it("truly simultaneous calls never pass the limit together", async () => {
    const owner = newOwner();
    const state = userStateFor(owner);
    const results = await Promise.all(Array.from({ length: 30 }, () => state.takeWriteSlot(owner, T0)));
    expect(results.filter((result) => result.allowed)).toHaveLength(WRITE_LIMIT);
    expect(results.filter((result) => !result.allowed)).toHaveLength(30 - WRITE_LIMIT);
  });

  it("counts each user in each company on its own", async () => {
    const alpha = { orgId: "org-limit-alpha", userId: "same-user" };
    const beta = { orgId: "org-limit-beta", userId: "same-user" };
    for (let i = 0; i < WRITE_LIMIT; i += 1) await userStateFor(alpha).takeWriteSlot(alpha, T0);
    expect(await userStateFor(alpha).takeWriteSlot(alpha, T0)).toMatchObject({ allowed: false });
    expect(await userStateFor(beta).takeWriteSlot(beta, T0)).toMatchObject({ allowed: true });
  });
});

// One valid call per write tool. If a tool's limit check were missing, this
// call would really run, so the arguments are harmless ones.
const validWriteCalls: Record<string, Record<string, unknown>> = {
  create_order: { customerId: 1, orderDate: "2026-06-15", items: [{ productId: 1, quantity: 1 }] },
  add_to_draft: { items: [{ productId: 1, quantity: 1 }] },
  clear_draft: {},
  submit_draft: {},
  add_policy_document: { documentId: "rate-limit-check", content: "# Check\n1. A rule." },
  update_company_settings: { currency: "EUR" },
  update_company_playbook: { salesTargets: ["Rate limit check target"] },
  invite_member: { email: "rate-limit@example.com" },
  remove_member: { email: "rate-limit@example.com" },
  bulk_import_orders: { csv: "order_date,customer_email,product_name,quantity\n2026-12-01,rate-limit@example.com,Stapler,1" },
};

describe("every write tool checks the limit first", () => {
  it("covers every tool that isn't read-only, so a new write tool can't skip the limit", async () => {
    const writeTools = (await listTools()).tools
      .filter((tool) => tool.annotations?.readOnlyHint !== true)
      .map((tool) => tool.name)
      .sort();
    expect(Object.keys(validWriteCalls).sort()).toEqual(writeTools);
  });

  it("with the limit used up, every write tool refuses with when to try again, and read tools still work", async () => {
    const ids = await getCachedAccountIds();
    const owner = { orgId: ids.orgId, userId: ids.userId };
    // Use up the limit right now, with the object's own clock.
    const state = userStateFor(owner);
    for (let i = 0; i < WRITE_LIMIT; i += 1) await state.takeWriteSlot(owner);

    for (const [tool, args] of Object.entries(validWriteCalls)) {
      const result = await callTool(tool, args);
      expect(result.isError, tool).toBe(true);
      const text = (result.content as Array<{ text: string }>)[0].text;
      expect(text, tool).toMatch(/^Rate limit reached: at most 20 write actions per minute/);
      expect(text, tool).toMatch(/Wait \d+ second\(s\) \(until \d{2}:\d{2}:\d{2} UTC\), then make this same call again/);
    }

    const read = await callTool("view_draft", {});
    expect(read.isError).toBeFalsy();
  });

  it("25 truly simultaneous add_to_draft calls through /mcp: exactly 20 go through, and the other 5 change nothing", async () => {
    // A fresh account, so its limit is untouched by the test above. All 25
    // calls are started before any is awaited, so they reach the user's
    // object together, not one after another while the window refills.
    const account = await createSecondTestAccount();
    const results = await Promise.all(
      Array.from({ length: 25 }, () => callTool("add_to_draft", { items: [{ productId: 1, quantity: 1 }] }, account.token)),
    );
    const passed = results.filter((result) => !result.isError);
    const limited = results.filter(
      (result) => result.isError && (result.content as Array<{ text: string }>)[0].text.startsWith("Rate limit reached"),
    );
    expect(passed).toHaveLength(WRITE_LIMIT);
    expect(limited).toHaveLength(25 - WRITE_LIMIT);

    // Each call that got through added 1; the refused ones added nothing.
    const draft = (await callTool("view_draft", {}, account.token)).structuredContent as {
      items: Array<{ productId: number; quantity: number }>;
    };
    expect(draft.items).toEqual([{ productId: 1, quantity: WRITE_LIMIT }]);
  });
});
