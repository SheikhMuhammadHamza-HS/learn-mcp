import { OrderValidationError, type CreateOrderResult } from "./sql";
import type { ClaimSubmitResult, DraftSnapshot, DraftView, SavedOrder } from "./user-state";

/**
 * The parts of the user's UserState object that a submit uses, already
 * bound to the verified caller. The tool passes the real object's methods;
 * tests pass the object too, or a stand-in that fails on purpose.
 */
export interface DraftStore {
  getDraft(): Promise<DraftView>;
  claimSubmit(reservedOrderId: number | null): Promise<ClaimSubmitResult>;
  completeSubmit(orderId: number, order: SavedOrder): Promise<boolean>;
  releaseSubmit(orderId: number): Promise<boolean>;
}

/** Where orders are saved: Neon through forTenant in the tool, a fake in tests. */
export interface OrderWriter {
  reserveOrderId(): Promise<number>;
  /** Saves the order under orderId, or returns the one already saved under it. */
  saveOrder(orderId: number, snapshot: DraftSnapshot): Promise<{ order: CreateOrderResult; alreadyExisted: boolean }>;
}

export type SubmitOutcome =
  /** alreadyExisted: an earlier submit of this same draft had saved it; nothing new was written now. */
  | { kind: "submitted"; order: SavedOrder; alreadyExisted: boolean }
  /** The draft has no lines. Nothing was created; lastOrder is the last order a submit saved, if any. */
  | { kind: "empty"; lastOrder: SavedOrder | null }
  | { kind: "incomplete"; missing: Array<"customerId" | "orderDate"> }
  /** create_order's own validation failed (an unknown customer or product). The draft is kept. */
  | { kind: "invalid"; message: string };

/**
 * Submits the draft at most once.
 *
 * 1. If no submit is pending, reserve an order ID from the sequence.
 * 2. claimSubmit, in one step inside the object: refuse an empty or
 *    incomplete draft, keep the first ID ever stored for this draft, and
 *    return it with the draft as it is now. Only that snapshot is ordered.
 * 3. Save the order under that ID. If it is already saved (a retry, or a
 *    second submit at the same time), the saved one comes back instead.
 * 4. Clear the draft only now that the order is saved.
 *
 * A failure between 3 and 4 leaves the ID pending, so the next submit
 * reuses it and finds the order already saved. A validation failure
 * releases the ID and keeps the draft, so the user can fix it.
 */
export async function submitDraft(store: DraftStore, orders: OrderWriter): Promise<SubmitOutcome> {
  const before = await store.getDraft();
  // Reserve only when needed: a pending submit already has its ID, and an
  // empty draft needs none (claimSubmit gives the precise answer either way).
  let reserved: number | null = null;
  if (before.pendingOrderId === null && before.draft.items.length > 0) {
    reserved = await orders.reserveOrderId();
  }

  let claim = await store.claimSubmit(reserved);
  if (claim.status === "needs_reservation") {
    // The pending submit seen above finished in the meantime and new lines
    // were added since: this is a new order, so it needs its own ID.
    claim = await store.claimSubmit(await orders.reserveOrderId());
  }
  if (claim.status === "empty") return { kind: "empty", lastOrder: claim.lastOrder };
  if (claim.status === "incomplete") return { kind: "incomplete", missing: claim.missing };
  if (claim.status === "needs_reservation") {
    throw new Error("claimSubmit asked for a reservation after being given one.");
  }

  let saved;
  try {
    saved = await orders.saveOrder(claim.orderId, claim.snapshot);
  } catch (error) {
    if (error instanceof OrderValidationError) {
      await store.releaseSubmit(claim.orderId);
      return { kind: "invalid", message: error.message };
    }
    // Anything else (a dropped connection, Neon down): keep the ID pending,
    // so the next submit_draft finishes this same order instead of a new one.
    throw error;
  }

  await store.completeSubmit(claim.orderId, saved.order);
  return { kind: "submitted", order: saved.order, alreadyExisted: saved.alreadyExisted };
}
