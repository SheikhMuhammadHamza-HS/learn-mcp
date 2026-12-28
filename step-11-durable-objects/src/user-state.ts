import { DurableObject, env } from "cloudflare:workers";
import { tenantObjectName, type TenantContext } from "./tenant";

/** The verified company and user an object belongs to. */
export type UserStateOwner = Pick<TenantContext, "orgId" | "userId">;

/**
 * Thrown when a call reaches an object that belongs to someone else. It
 * should never happen, because userStateFor() builds the name from the
 * verified caller; seeing it means a routing bug, so it fails loudly.
 */
export class UserStateOwnerError extends Error {}

// The write rate limit: at most WRITE_LIMIT write-tool calls per user (in
// one company) in any WRITE_WINDOW_MS, a sliding window.
export const WRITE_LIMIT = 20;
export const WRITE_WINDOW_MS = 60_000;

export type WriteSlotResult =
  | { allowed: true; remaining: number }
  /** retryAfterSeconds: when the oldest call in the window drops out and a slot frees up. */
  | { allowed: false; retryAfterSeconds: number; retryAt: number };

/** A draft untouched for this long is deleted by the object's alarm. */
export const DRAFT_TTL_MS = 24 * 60 * 60 * 1000;

// The same caps create_order has, so a draft that fits here also fits there.
export const MAX_DRAFT_LINES = 50;
export const MAX_LINE_QUANTITY = 1000;

export interface DraftItem {
  productId: number;
  quantity: number;
}

export interface Draft {
  customerId: number | null;
  orderDate: string | null;
  /** One line per product; adding the same product again adds to its quantity. */
  items: DraftItem[];
  /** When the draft last changed (ms since epoch), or null for an empty draft. */
  updatedAt: number | null;
}

/** A complete draft, frozen at the moment a submit claimed it. */
export interface DraftSnapshot {
  customerId: number;
  orderDate: string;
  items: DraftItem[];
}

/** The order a submit saved, kept so a later submit can point to it. */
export interface SavedOrder {
  orderId: number;
  orderDate: string;
  total: string;
  itemCount: number;
}

export interface DraftView {
  draft: Draft;
  /** Set while a submit has claimed the draft and not finished yet. */
  pendingOrderId: number | null;
  lastOrder: SavedOrder | null;
}

export interface DraftChange {
  customerId?: number;
  orderDate?: string;
  items?: DraftItem[];
}

export type AddToDraftResult =
  | { ok: true; draft: Draft }
  | { ok: false; reason: "submit_pending"; pendingOrderId: number }
  | { ok: false; reason: "too_many_lines" | "quantity_too_large"; message: string };

export type ClearDraftResult =
  | { ok: true; removedLines: number }
  | { ok: false; reason: "submit_pending"; pendingOrderId: number };

export type ClaimSubmitResult =
  | { status: "claimed"; orderId: number; snapshot: DraftSnapshot }
  /** Nothing to order: the draft has no lines (it may have been submitted already). */
  | { status: "empty"; lastOrder: SavedOrder | null }
  | { status: "incomplete"; missing: Array<"customerId" | "orderDate"> }
  /** No submit is pending and none was reserved: reserve an order ID and claim again. */
  | { status: "needs_reservation" };

/**
 * Per-user state for one signed-in user in one company: a draft order now,
 * and a rate-limit counter in a later step. The /mcp handler stays
 * stateless (createMcpHandler builds a fresh McpServer per request); this
 * object is only a store that tools call, like Neon or KV.
 *
 * One object per name, and the name is org:<orgId>:user:<userId>, so every
 * request for this user in this company reaches this one object, which
 * handles them one at a time. Storage is the object's own SQLite database.
 * Nothing is kept in class fields between calls: the object can be evicted
 * whenever it is idle, and only storage survives that.
 *
 * Every method does its reads and writes as one step with no await in
 * between, so two calls can never interleave halfway through. The only
 * awaits are setAlarm and deleteAlarm at the end, which are storage
 * operations: the object lets no other call in while they run. There is
 * never a fetch, which would let one in.
 */
export class UserState extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    // Runs before any request is delivered, so no call ever sees a missing
    // table. Only local SQL here: no fetch, which would hold up every request.
    ctx.blockConcurrencyWhile(async () => {
      ctx.storage.sql.exec(
        `create table if not exists owner (
           id integer primary key check (id = 1),
           org_id text not null,
           user_id text not null
         );
         create table if not exists draft (
           id integer primary key check (id = 1),
           customer_id integer,
           order_date text,
           updated_at integer not null
         );
         create table if not exists draft_items (
           product_id integer primary key,
           quantity integer not null check (quantity > 0)
         );
         create table if not exists submit_state (
           id integer primary key check (id = 1),
           pending_order_id integer,
           last_order text
         );
         create table if not exists write_calls (
           id integer primary key autoincrement,
           at integer not null
         );
         create index if not exists write_calls_at on write_calls (at);`,
      );
    });
  }

  /**
   * Records the owner on first use and returns it; refuses any other caller.
   * Every method below calls this first. It is a second check behind the
   * name: the name already comes from the verified IDs, and this proves the
   * object agrees.
   */
  ensureOwner(owner: UserStateOwner): UserStateOwner {
    const expectedName = tenantObjectName(owner);
    // ctx.id.name is set for objects reached by name, as userStateFor does.
    if (this.ctx.id.name !== undefined && this.ctx.id.name !== expectedName) {
      throw new UserStateOwnerError("This state object belongs to a different user or company.");
    }
    const rows = this.ctx.storage.sql
      .exec<{ org_id: string; user_id: string }>("select org_id, user_id from owner where id = 1")
      .toArray();
    if (rows.length === 0) {
      this.ctx.storage.sql.exec(
        "insert into owner (id, org_id, user_id) values (1, ?, ?)",
        owner.orgId,
        owner.userId,
      );
      return { orgId: owner.orgId, userId: owner.userId };
    }
    const stored = rows[0];
    if (stored.org_id !== owner.orgId || stored.user_id !== owner.userId) {
      throw new UserStateOwnerError("This state object belongs to a different user or company.");
    }
    return { orgId: stored.org_id, userId: stored.user_id };
  }

  /**
   * Takes one write slot, or says when the next one frees up. Called at the
   * start of every write tool. One synchronous step: it deletes calls older
   * than the window itself (nothing else cleans this table), counts what is
   * left and records this call, with no await in between, so even calls
   * that arrive at the same moment can never pass the limit together.
   * `now` is only passed by tests; the object's own clock is used otherwise.
   */
  takeWriteSlot(owner: UserStateOwner, now: number = Date.now()): WriteSlotResult {
    this.ensureOwner(owner);
    return this.ctx.storage.transactionSync(() => {
      const sql = this.ctx.storage.sql;
      sql.exec("delete from write_calls where at <= ?", now - WRITE_WINDOW_MS);
      const { count, oldest } = sql
        .exec<{ count: number; oldest: number | null }>("select count(*) as count, min(at) as oldest from write_calls")
        .one();
      if (count >= WRITE_LIMIT) {
        // The oldest call leaves the window at oldest + window; never say 0 seconds.
        const retryAt = (oldest as number) + WRITE_WINDOW_MS;
        return { allowed: false as const, retryAfterSeconds: Math.max(1, Math.ceil((retryAt - now) / 1000)), retryAt };
      }
      sql.exec("insert into write_calls (at) values (?)", now);
      return { allowed: true as const, remaining: WRITE_LIMIT - count - 1 };
    });
  }

  /** The draft, any submit in progress and the last order a submit saved. */
  getDraft(owner: UserStateOwner): DraftView {
    this.ensureOwner(owner);
    const submit = this.readSubmitState();
    return { draft: this.readDraft(), pendingOrderId: submit.pendingOrderId, lastOrder: submit.lastOrder };
  }

  /**
   * Sets the customer and date and adds lines. A product already in the
   * draft gets the new quantity added to its old one. Refused while a
   * submit is pending, because that submit is ordering exactly the draft it
   * claimed and a line added now would be silently left out of the order.
   */
  async addToDraft(owner: UserStateOwner, change: DraftChange, now: number): Promise<AddToDraftResult> {
    this.ensureOwner(owner);
    const pending = this.readSubmitState().pendingOrderId;
    if (pending !== null) return { ok: false, reason: "submit_pending", pendingOrderId: pending };

    // Check the whole change against the caps before writing any of it.
    const quantities = new Map(this.readDraft().items.map((item) => [item.productId, item.quantity]));
    for (const item of change.items ?? []) {
      quantities.set(item.productId, (quantities.get(item.productId) ?? 0) + item.quantity);
    }
    if (quantities.size > MAX_DRAFT_LINES) {
      return {
        ok: false,
        reason: "too_many_lines",
        message: `A draft can hold at most ${MAX_DRAFT_LINES} different products; this change would make ${quantities.size}. Nothing was added.`,
      };
    }
    for (const [productId, quantity] of quantities) {
      if (quantity > MAX_LINE_QUANTITY) {
        return {
          ok: false,
          reason: "quantity_too_large",
          message: `Product ${productId} would reach a quantity of ${quantity}, above the limit of ${MAX_LINE_QUANTITY} per line. Nothing was added.`,
        };
      }
    }

    this.ctx.storage.transactionSync(() => {
      const sql = this.ctx.storage.sql;
      sql.exec(
        `insert into draft (id, customer_id, order_date, updated_at) values (1, ?, ?, ?)
         on conflict (id) do update set
           customer_id = coalesce(excluded.customer_id, draft.customer_id),
           order_date = coalesce(excluded.order_date, draft.order_date),
           updated_at = excluded.updated_at`,
        change.customerId ?? null,
        change.orderDate ?? null,
        now,
      );
      for (const [productId, quantity] of quantities) {
        sql.exec(
          `insert into draft_items (product_id, quantity) values (?, ?)
           on conflict (product_id) do update set quantity = excluded.quantity`,
          productId,
          quantity,
        );
      }
    });
    // Every change pushes the clean-up back to 24 hours after it. One alarm
    // per object: setting it again replaces the earlier one.
    await this.ctx.storage.setAlarm(now + DRAFT_TTL_MS);
    return { ok: true, draft: this.readDraft() };
  }

  /** Empties the draft. Refused while a submit is pending, for the same reason as addToDraft. */
  async clearDraft(owner: UserStateOwner): Promise<ClearDraftResult> {
    this.ensureOwner(owner);
    const pending = this.readSubmitState().pendingOrderId;
    if (pending !== null) return { ok: false, reason: "submit_pending", pendingOrderId: pending };
    const removedLines = this.readDraft().items.length;
    this.deleteDraft();
    // No draft, nothing to expire.
    await this.ctx.storage.deleteAlarm();
    return { ok: true, removedLines };
  }

  /**
   * Claims the draft for one submit, in one step: reads the draft, refuses
   * an empty or incomplete one, keeps the first order ID ever reserved for
   * it (a second submit, or a retry, gets that same ID back) and returns
   * that ID with the draft as it is now. The order is made from this
   * snapshot only, and the draft can't change until the submit completes
   * or is released, so what is ordered is exactly what was claimed.
   *
   * reservedOrderId is null when the caller saw a pending submit and wants
   * to finish it; if that submit has finished since, the draft is now empty
   * (or new), and the answer says so.
   */
  claimSubmit(owner: UserStateOwner, reservedOrderId: number | null): ClaimSubmitResult {
    this.ensureOwner(owner);
    const draft = this.readDraft();
    const submit = this.readSubmitState();
    if (draft.items.length === 0) return { status: "empty", lastOrder: submit.lastOrder };
    const missing: Array<"customerId" | "orderDate"> = [];
    if (draft.customerId === null) missing.push("customerId");
    if (draft.orderDate === null) missing.push("orderDate");
    if (missing.length > 0) return { status: "incomplete", missing };

    let orderId = submit.pendingOrderId;
    if (orderId === null) {
      if (reservedOrderId === null) return { status: "needs_reservation" };
      orderId = reservedOrderId;
      this.ctx.storage.sql.exec(
        `insert into submit_state (id, pending_order_id) values (1, ?)
         on conflict (id) do update set pending_order_id = excluded.pending_order_id`,
        orderId,
      );
    }
    return {
      status: "claimed",
      orderId,
      snapshot: { customerId: draft.customerId as number, orderDate: draft.orderDate as string, items: draft.items },
    };
  }

  /**
   * Finishes a submit once its order is saved in Neon: clears the draft and
   * the pending ID together and remembers the order. Only the submit that
   * holds the pending ID can finish it; a second caller with the same ID
   * after it finished changes nothing. Returns whether this call finished it.
   */
  async completeSubmit(owner: UserStateOwner, orderId: number, order: SavedOrder): Promise<boolean> {
    this.ensureOwner(owner);
    if (this.readSubmitState().pendingOrderId !== orderId) return false;
    this.ctx.storage.transactionSync(() => {
      this.deleteDraft();
      this.ctx.storage.sql.exec(
        "update submit_state set pending_order_id = null, last_order = ? where id = 1",
        JSON.stringify(order),
      );
    });
    await this.ctx.storage.deleteAlarm();
    return true;
  }

  /**
   * The clean-up alarm, set by addToDraft for 24 hours after the draft's
   * last change. The runtime wakes the object for it even if no request has
   * arrived for a day. It deletes a draft untouched for 24 hours together
   * with any pending_order_id, so a submit that was left half done can't
   * finish later from a draft the user no longer sees. (If that submit had
   * already saved its order, the order stays in Neon; only the draft goes.)
   *
   * Alarms run at least once and may run twice, so this is safe to repeat:
   * it decides from the stored updated_at, never from "the alarm fired".
   */
  async alarm(): Promise<void> {
    await this.expireStaleDraft(Date.now());
  }

  /**
   * The alarm's work, with the time passed in so tests can choose it.
   * Returns what it did, for tests and logs.
   */
  async expireStaleDraft(now: number): Promise<"no_draft" | "expired" | "rescheduled"> {
    const { updatedAt } = this.readDraft();
    if (updatedAt === null) return "no_draft";
    const expiresAt = updatedAt + DRAFT_TTL_MS;
    if (now < expiresAt) {
      // Fired early (or the draft changed since): wait for the real time.
      await this.ctx.storage.setAlarm(expiresAt);
      return "rescheduled";
    }
    this.ctx.storage.transactionSync(() => {
      this.deleteDraft();
      this.ctx.storage.sql.exec("update submit_state set pending_order_id = null where id = 1");
    });
    return "expired";
  }

  /**
   * Gives up a submit whose draft failed validation (an unknown customer or
   * product), so the user can fix the draft. The draft itself is kept, and
   * the reserved ID is simply never used. Returns whether it was released.
   */
  releaseSubmit(owner: UserStateOwner, orderId: number): boolean {
    this.ensureOwner(owner);
    if (this.readSubmitState().pendingOrderId !== orderId) return false;
    this.ctx.storage.sql.exec("update submit_state set pending_order_id = null where id = 1");
    return true;
  }

  private readDraft(): Draft {
    const sql = this.ctx.storage.sql;
    const header = sql
      .exec<{ customer_id: number | null; order_date: string | null; updated_at: number }>(
        "select customer_id, order_date, updated_at from draft where id = 1",
      )
      .toArray()[0];
    const items = sql
      .exec<{ product_id: number; quantity: number }>("select product_id, quantity from draft_items order by product_id")
      .toArray()
      .map((row) => ({ productId: row.product_id, quantity: row.quantity }));
    return {
      customerId: header?.customer_id ?? null,
      orderDate: header?.order_date ?? null,
      items,
      updatedAt: header?.updated_at ?? null,
    };
  }

  private readSubmitState(): { pendingOrderId: number | null; lastOrder: SavedOrder | null } {
    const row = this.ctx.storage.sql
      .exec<{ pending_order_id: number | null; last_order: string | null }>(
        "select pending_order_id, last_order from submit_state where id = 1",
      )
      .toArray()[0];
    return {
      pendingOrderId: row?.pending_order_id ?? null,
      lastOrder: row?.last_order ? (JSON.parse(row.last_order) as SavedOrder) : null,
    };
  }

  private deleteDraft(): void {
    this.ctx.storage.sql.exec("delete from draft; delete from draft_items;");
  }
}

/**
 * The signed-in user's own UserState object. The name is built only from
 * the verified caller (the company and user resolved from the token by
 * resolveTenant), never from tool input, so a caller can never name, and so
 * never reach, another user's or another company's object.
 */
export function userStateFor(caller: UserStateOwner): DurableObjectStub<UserState> {
  return env.USER_STATE.getByName(tenantObjectName(caller));
}
