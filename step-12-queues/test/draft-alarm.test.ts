import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { DRAFT_TTL_MS, userStateFor, type UserStateOwner } from "../src/user-state";

// The UserState object alone (local, no database): its alarm deletes a
// draft untouched for 24 hours, together with any pending submit.

let ownerCount = 0;
function newOwner(): UserStateOwner {
  ownerCount += 1;
  return { orgId: `org-alarm-${ownerCount}`, userId: `user-${ownerCount}` };
}

const DAY = DRAFT_TTL_MS;
const FULL = { customerId: 7, orderDate: "2026-12-28", items: [{ productId: 1, quantity: 2 }] };

async function alarmTime(owner: UserStateOwner): Promise<number | null> {
  return runInDurableObject(userStateFor(owner), (_instance, ctx) => ctx.storage.getAlarm());
}

describe("draft clean-up alarm", () => {
  it("adding to the draft sets the alarm 24 hours after the change, and each change moves it", async () => {
    const owner = newOwner();
    const state = userStateFor(owner);
    const t = Date.now();
    await state.addToDraft(owner, FULL, t);
    expect(await alarmTime(owner)).toBe(t + DAY);
    await state.addToDraft(owner, { items: [{ productId: 2, quantity: 1 }] }, t + 1000);
    expect(await alarmTime(owner)).toBe(t + 1000 + DAY);
  });

  it("clearing the draft or completing a submit removes the alarm", async () => {
    const cleared = newOwner();
    await userStateFor(cleared).addToDraft(cleared, FULL, Date.now());
    await userStateFor(cleared).clearDraft(cleared);
    expect(await alarmTime(cleared)).toBeNull();

    const submitted = newOwner();
    const state = userStateFor(submitted);
    await state.addToDraft(submitted, FULL, Date.now());
    await state.claimSubmit(submitted, 1001);
    await state.completeSubmit(submitted, 1001, { orderId: 1001, orderDate: "2026-12-28", total: "10.00", itemCount: 1 });
    expect(await alarmTime(submitted)).toBeNull();
  });

  it("the alarm deletes a draft untouched for 24 hours", async () => {
    const owner = newOwner();
    const state = userStateFor(owner);
    // Last changed 25 hours ago, so its alarm time has already passed.
    await state.addToDraft(owner, FULL, Date.now() - 25 * 60 * 60 * 1000);
    // An alarm time in the past may fire on its own before this line; either
    // way, by now it has run, and nothing is left scheduled.
    await runDurableObjectAlarm(state);
    expect(await alarmTime(owner)).toBeNull();
    const view = await state.getDraft(owner);
    expect(view.draft).toEqual({ customerId: null, orderDate: null, items: [], updatedAt: null });
    // Running it again (alarms run at least once) changes nothing.
    expect(await runInDurableObject(state, (instance) => instance.expireStaleDraft(Date.now()))).toBe("no_draft");
  });

  it("deletes pending_order_id together with the draft", async () => {
    const owner = newOwner();
    const state = userStateFor(owner);
    const t = Date.now();
    await state.addToDraft(owner, FULL, t);
    await state.claimSubmit(owner, 1001);
    expect((await state.getDraft(owner)).pendingOrderId).toBe(1001);

    expect(await runInDurableObject(state, (instance) => instance.expireStaleDraft(t + DAY))).toBe("expired");
    const view = await state.getDraft(owner);
    expect(view.pendingOrderId).toBeNull();
    expect(view.draft.items).toEqual([]);
    // A new draft can be built straight away.
    expect((await state.addToDraft(owner, FULL, t + DAY + 1)).ok).toBe(true);
  });

  it("keeps a draft changed less than 24 hours ago and waits for its real expiry", async () => {
    const owner = newOwner();
    const state = userStateFor(owner);
    const t = Date.now();
    await state.addToDraft(owner, FULL, t);
    expect(await runInDurableObject(state, (instance) => instance.expireStaleDraft(t + DAY - 1))).toBe("rescheduled");
    expect((await state.getDraft(owner)).draft.items).toEqual(FULL.items);
    expect(await alarmTime(owner)).toBe(t + DAY);
  });

  it("only touches its own user's draft", async () => {
    const stale = { orgId: "org-alarm-alpha", userId: "same-user" };
    const fresh = { orgId: "org-alarm-beta", userId: "same-user" };
    await userStateFor(stale).addToDraft(stale, FULL, Date.now() - 2 * DAY);
    await userStateFor(fresh).addToDraft(fresh, FULL, Date.now());
    await runDurableObjectAlarm(userStateFor(stale)); // may already have fired on its own
    expect((await userStateFor(stale).getDraft(stale)).draft.items).toEqual([]);
    expect((await userStateFor(fresh).getDraft(fresh)).draft.items).toEqual(FULL.items);
  });
});
