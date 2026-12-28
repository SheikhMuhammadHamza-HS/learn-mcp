import { describe, expect, it } from "vitest";
import { submitDraft, type DraftStore, type OrderWriter } from "../src/drafts";
import { OrderValidationError, type CreateOrderResult } from "../src/sql";
import { userStateFor, type DraftSnapshot, type UserStateOwner } from "../src/user-state";

// Every test here uses the real UserState object (local, in the Workers test
// runtime) and a fake order writer in memory instead of Neon, so nothing is
// written to any database. createOrderOnce's own `on conflict` behaviour
// against real Postgres is tested in test/db/create-order-once.test.ts.

let ownerCount = 0;
/** A fresh user in a fresh company, so every test gets its own empty object. */
function newOwner(): UserStateOwner {
  ownerCount += 1;
  return { orgId: `org-drafts-${ownerCount}`, userId: `user-${ownerCount}` };
}

/** The tool's own wiring: the user's object, bound to the verified owner. */
function storeFor(owner: UserStateOwner): DraftStore {
  const state = userStateFor(owner);
  return {
    getDraft: () => state.getDraft(owner),
    claimSubmit: (reserved) => state.claimSubmit(owner, reserved),
    completeSubmit: (orderId, order) => state.completeSubmit(owner, orderId, order),
    releaseSubmit: (orderId) => state.releaseSubmit(owner, orderId),
  };
}

// A real, current time for draft changes: each change sets a clean-up alarm
// 24 hours later, and a time long past would make that alarm fire mid-test.
const NOW = Date.now();

const tick = () => new Promise((resolve) => setTimeout(resolve, 5));

/**
 * Orders "saved" in memory. saveOrder behaves like createOrderOnce: the
 * check and the write happen in one synchronous step, as Postgres's
 * `on conflict do nothing` makes them, so an ID is saved at most once.
 */
function fakeOrders(options: { reject?: (snapshot: DraftSnapshot) => string | null } = {}) {
  const saved = new Map<number, { order: CreateOrderResult; snapshot: DraftSnapshot }>();
  let nextId = 5000;
  const writer: OrderWriter = {
    async reserveOrderId() {
      await tick();
      return nextId++;
    },
    async saveOrder(orderId, snapshot) {
      await tick();
      const problem = options.reject?.(snapshot);
      if (problem) throw new OrderValidationError(problem);
      const existing = saved.get(orderId);
      if (existing) return { order: existing.order, alreadyExisted: true };
      const order = { orderId, orderDate: snapshot.orderDate, total: "10.00", itemCount: snapshot.items.length };
      saved.set(orderId, { order, snapshot });
      return { order, alreadyExisted: false };
    },
  };
  return { saved, writer };
}

async function fillDraft(owner: UserStateOwner) {
  const result = await userStateFor(owner).addToDraft(
    owner,
    { customerId: 7, orderDate: "2026-12-28", items: [{ productId: 1, quantity: 2 }] },
    Date.now(),
  );
  expect(result.ok).toBe(true);
}

/** Awaits a promise that is expected to reject, without expect().rejects (see user-state.test.ts). */
async function rejectionOf(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  return undefined;
}

describe("UserState draft", () => {
  it("adds lines, merging the same product", async () => {
    const owner = newOwner();
    const state = userStateFor(owner);
    await state.addToDraft(owner, { customerId: 7, items: [{ productId: 1, quantity: 2 }] }, NOW + 1);
    await state.addToDraft(owner, { orderDate: "2026-12-28", items: [{ productId: 1, quantity: 3 }, { productId: 2, quantity: 1 }] }, NOW + 2);
    const view = await state.getDraft(owner);
    expect(view.draft).toEqual({
      customerId: 7,
      orderDate: "2026-12-28",
      items: [
        { productId: 1, quantity: 5 },
        { productId: 2, quantity: 1 },
      ],
      updatedAt: NOW + 2,
    });
  });

  it("refuses a change that would pass the per-line quantity cap, and adds none of it", async () => {
    const owner = newOwner();
    const state = userStateFor(owner);
    await state.addToDraft(owner, { items: [{ productId: 1, quantity: 900 }] }, NOW + 1);
    const result = await state.addToDraft(owner, { items: [{ productId: 2, quantity: 1 }, { productId: 1, quantity: 200 }] }, NOW + 2);
    expect(result).toMatchObject({ ok: false, reason: "quantity_too_large" });
    expect((await state.getDraft(owner)).draft.items).toEqual([{ productId: 1, quantity: 900 }]);
  });

  it("clears the draft", async () => {
    const owner = newOwner();
    await fillDraft(owner);
    expect(await userStateFor(owner).clearDraft(owner)).toEqual({ ok: true, removedLines: 1 });
    expect((await userStateFor(owner).getDraft(owner)).draft.items).toEqual([]);
  });
});

describe("claimSubmit", () => {
  it("refuses an empty draft and reserves nothing", async () => {
    const owner = newOwner();
    expect(await userStateFor(owner).claimSubmit(owner, 1001)).toEqual({ status: "empty", lastOrder: null });
    expect((await userStateFor(owner).getDraft(owner)).pendingOrderId).toBeNull();
  });

  it("refuses a draft without a customer or date", async () => {
    const owner = newOwner();
    await userStateFor(owner).addToDraft(owner, { items: [{ productId: 1, quantity: 1 }] }, NOW + 1);
    expect(await userStateFor(owner).claimSubmit(owner, 1001)).toEqual({
      status: "incomplete",
      missing: ["customerId", "orderDate"],
    });
  });

  it("keeps the first reserved ID when two claims arrive at once", async () => {
    const owner = newOwner();
    await fillDraft(owner);
    const state = userStateFor(owner);
    const [first, second] = await Promise.all([state.claimSubmit(owner, 1001), state.claimSubmit(owner, 1002)]);
    expect(first.status).toBe("claimed");
    expect(second.status).toBe("claimed");
    if (first.status === "claimed" && second.status === "claimed") {
      expect(first.orderId).toBe(second.orderId);
      expect(first.snapshot).toEqual(second.snapshot);
    }
  });

  it("refuses add_to_draft and clear_draft while a submit is pending, and allows them after release", async () => {
    const owner = newOwner();
    await fillDraft(owner);
    const state = userStateFor(owner);
    await state.claimSubmit(owner, 1001);
    expect(await state.addToDraft(owner, { items: [{ productId: 9, quantity: 1 }] }, NOW + 2)).toEqual({
      ok: false,
      reason: "submit_pending",
      pendingOrderId: 1001,
    });
    expect(await state.clearDraft(owner)).toEqual({ ok: false, reason: "submit_pending", pendingOrderId: 1001 });

    expect(await state.releaseSubmit(owner, 1001)).toBe(true);
    expect((await state.addToDraft(owner, { items: [{ productId: 9, quantity: 1 }] }, NOW + 3)).ok).toBe(true);
  });

  it("only finishes the submit that holds the pending ID", async () => {
    const owner = newOwner();
    await fillDraft(owner);
    const state = userStateFor(owner);
    await state.claimSubmit(owner, 1001);
    const order = { orderId: 1001, orderDate: "2026-12-28", total: "10.00", itemCount: 1 };
    expect(await state.completeSubmit(owner, 9999, { ...order, orderId: 9999 })).toBe(false);
    expect(await state.completeSubmit(owner, 1001, order)).toBe(true);
    expect(await state.completeSubmit(owner, 1001, order)).toBe(false);
    const view = await state.getDraft(owner);
    expect(view.draft.items).toEqual([]);
    expect(view.pendingOrderId).toBeNull();
    expect(view.lastOrder).toEqual(order);
  });
});

describe("submitDraft", () => {
  it("creates one order from the draft and empties it", async () => {
    const owner = newOwner();
    await fillDraft(owner);
    const orders = fakeOrders();
    const outcome = await submitDraft(storeFor(owner), orders.writer);
    expect(outcome).toMatchObject({ kind: "submitted", alreadyExisted: false });
    expect(orders.saved.size).toBe(1);
    const view = await userStateFor(owner).getDraft(owner);
    expect(view.draft.items).toEqual([]);
    expect(view.pendingOrderId).toBeNull();
  });

  it("a retry after a failure between saving and clearing returns the same order, not a second one", async () => {
    const owner = newOwner();
    await fillDraft(owner);
    const orders = fakeOrders();
    const failingOnce = { ...storeFor(owner) };
    let failed = false;
    failingOnce.completeSubmit = async (orderId, order) => {
      if (!failed) {
        failed = true;
        throw new Error("connection lost after the order was saved");
      }
      return storeFor(owner).completeSubmit(orderId, order);
    };

    const error = await rejectionOf(submitDraft(failingOnce, orders.writer));
    expect(error).toBeInstanceOf(Error);
    expect(orders.saved.size).toBe(1);
    const [firstId] = orders.saved.keys();
    expect((await userStateFor(owner).getDraft(owner)).pendingOrderId).toBe(firstId);

    const retry = await submitDraft(failingOnce, orders.writer);
    expect(retry).toMatchObject({ kind: "submitted", alreadyExisted: true, order: { orderId: firstId } });
    expect(orders.saved.size).toBe(1);
    expect((await userStateFor(owner).getDraft(owner)).draft.items).toEqual([]);
  });

  it("two submits at once give one order", async () => {
    const owner = newOwner();
    await fillDraft(owner);
    const orders = fakeOrders();
    const [a, b] = await Promise.all([submitDraft(storeFor(owner), orders.writer), submitDraft(storeFor(owner), orders.writer)]);
    expect(orders.saved.size).toBe(1);
    const [orderId] = orders.saved.keys();
    for (const outcome of [a, b]) {
      // Either both share the one order, or the slower one found the draft
      // already submitted and says nothing new was created.
      if (outcome.kind === "submitted") expect(outcome.order.orderId).toBe(orderId);
      else expect(outcome).toEqual({ kind: "empty", lastOrder: expect.objectContaining({ orderId }) });
    }
    expect([a, b].filter((outcome) => outcome.kind === "submitted" && !outcome.alreadyExisted)).toHaveLength(1);
  });

  it("a slow second submit that started before the first finished creates nothing new", async () => {
    const owner = newOwner();
    await fillDraft(owner);
    const orders = fakeOrders();

    // The second submit reads the draft and starts reserving an ID, then
    // stalls until the first submit has completely finished.
    let releaseSlow!: () => void;
    const slowGate = new Promise<void>((resolve) => (releaseSlow = resolve));
    let slowReserving!: () => void;
    const slowStarted = new Promise<void>((resolve) => (slowReserving = resolve));
    const slowWriter: OrderWriter = {
      async reserveOrderId() {
        slowReserving();
        await slowGate;
        return orders.writer.reserveOrderId();
      },
      saveOrder: (orderId, snapshot) => orders.writer.saveOrder(orderId, snapshot),
    };

    const slow = submitDraft(storeFor(owner), slowWriter);
    await slowStarted;
    const first = await submitDraft(storeFor(owner), orders.writer);
    expect(first).toMatchObject({ kind: "submitted", alreadyExisted: false });
    releaseSlow();

    const second = await slow;
    expect(second.kind).toBe("empty");
    if (second.kind === "empty" && first.kind === "submitted") {
      expect(second.lastOrder?.orderId).toBe(first.order.orderId);
    }
    expect(orders.saved.size).toBe(1);
  });

  it("orders a line added while the order ID was being reserved", async () => {
    const owner = newOwner();
    await fillDraft(owner);
    const orders = fakeOrders();
    const addingWhileReserving: OrderWriter = {
      async reserveOrderId() {
        const added = await userStateFor(owner).addToDraft(owner, { items: [{ productId: 2, quantity: 4 }] }, Date.now());
        expect(added.ok).toBe(true);
        return orders.writer.reserveOrderId();
      },
      saveOrder: (orderId, snapshot) => orders.writer.saveOrder(orderId, snapshot),
    };
    await submitDraft(storeFor(owner), addingWhileReserving);
    const [{ snapshot }] = orders.saved.values();
    expect(snapshot.items).toEqual([
      { productId: 1, quantity: 2 },
      { productId: 2, quantity: 4 },
    ]);
  });

  it("says nothing new was created for an empty draft, and names the last order", async () => {
    const owner = newOwner();
    const orders = fakeOrders();
    expect(await submitDraft(storeFor(owner), orders.writer)).toEqual({ kind: "empty", lastOrder: null });

    await fillDraft(owner);
    const first = await submitDraft(storeFor(owner), orders.writer);
    const again = await submitDraft(storeFor(owner), orders.writer);
    expect(first.kind).toBe("submitted");
    if (first.kind === "submitted") expect(again).toEqual({ kind: "empty", lastOrder: first.order });
    expect(orders.saved.size).toBe(1);
  });

  it("releases the reservation and keeps the draft when validation fails", async () => {
    const owner = newOwner();
    await fillDraft(owner);
    const orders = fakeOrders({ reject: () => "Customer 7 does not exist in your company." });
    const outcome = await submitDraft(storeFor(owner), orders.writer);
    expect(outcome).toEqual({ kind: "invalid", message: "Customer 7 does not exist in your company." });
    const view = await userStateFor(owner).getDraft(owner);
    expect(view.pendingOrderId).toBeNull();
    expect(view.draft.items).toEqual([{ productId: 1, quantity: 2 }]);
    expect(orders.saved.size).toBe(0);
  });

  it("refuses an incomplete draft and leaves no pending order ID", async () => {
    const owner = newOwner();
    await userStateFor(owner).addToDraft(owner, { items: [{ productId: 1, quantity: 1 }] }, NOW + 1);
    const orders = fakeOrders();
    expect(await submitDraft(storeFor(owner), orders.writer)).toEqual({
      kind: "incomplete",
      missing: ["customerId", "orderDate"],
    });
    expect((await userStateFor(owner).getDraft(owner)).pendingOrderId).toBeNull();
  });
});
