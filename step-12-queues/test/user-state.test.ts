import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { tenantObjectName } from "../src/tenant";
import { UserState, userStateFor } from "../src/user-state";

// The same user ID in two companies. IDs are only unique inside the system
// that issued them, so this must still give two separate objects.
const inAlpha = { orgId: "orgAlpha", userId: "user-1" };
const inBeta = { orgId: "orgBeta", userId: "user-1" };

describe("UserState naming", () => {
  it("names the object by company and user", () => {
    expect(tenantObjectName(inAlpha)).toBe("org:orgAlpha:user:user-1");
    expect(tenantObjectName(inBeta)).toBe("org:orgBeta:user:user-1");
  });

  it("gives the same user ID in two companies two different objects", () => {
    const alphaId = env.USER_STATE.idFromName(tenantObjectName(inAlpha));
    const betaId = env.USER_STATE.idFromName(tenantObjectName(inBeta));
    expect(alphaId.equals(betaId)).toBe(false);
  });

  it("gives the same company and user the same object every time", () => {
    const first = env.USER_STATE.idFromName(tenantObjectName(inAlpha));
    const second = env.USER_STATE.idFromName(tenantObjectName(inAlpha));
    expect(first.equals(second)).toBe(true);
  });

  it("keeps each company's storage apart for the same user ID", async () => {
    const alpha = userStateFor(inAlpha);
    const beta = userStateFor(inBeta);

    expect(await alpha.ensureOwner(inAlpha)).toEqual(inAlpha);
    expect(await beta.ensureOwner(inBeta)).toEqual(inBeta);

    // Each object's own storage holds only its own owner.
    const owners = (instance: UserState, state: DurableObjectState) =>
      state.storage.sql.exec<{ org_id: string; user_id: string }>("select org_id, user_id from owner").toArray();
    expect(await runInDurableObject(alpha, owners)).toEqual([{ org_id: "orgAlpha", user_id: "user-1" }]);
    expect(await runInDurableObject(beta, owners)).toEqual([{ org_id: "orgBeta", user_id: "user-1" }]);
  });

  it("refuses a caller from another company that reaches the wrong object", async () => {
    const alpha = userStateFor(inAlpha);
    await alpha.ensureOwner(inAlpha);
    // Awaited in try/catch rather than expect().rejects: an RPC call returns
    // a special promise, and handing it to .rejects leaves a second,
    // unhandled rejection behind.
    let error: unknown;
    try {
      await alpha.ensureOwner(inBeta);
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toMatch(/different user or company/);
  });
});
