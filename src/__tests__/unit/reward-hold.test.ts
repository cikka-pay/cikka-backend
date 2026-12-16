import { beforeEach, describe, expect, it, vi } from "vitest";

// In-memory stand-ins for the two tables the hold touches.
const state = vi.hoisted(() => ({ holds: [] as any[], txns: [] as any[] }));

vi.mock("../../config/prisma", () => {
  const isActive = (h: any, where: any) =>
    h.userId === where.userId &&
    (!where.status || h.status === where.status) &&
    (!where.sessionId || h.sessionId === where.sessionId) &&
    (!where.OR || where.OR.some((c: any) => (c.sessionId && h.sessionId === c.sessionId) || (c.setuOrderId && h.setuOrderId === c.setuOrderId))) &&
    (!where.expiresAt?.gt || h.expiresAt > where.expiresAt.gt);
  return {
    prisma: {
      bbpsTransaction: {
        findFirst: async ({ where }: any) =>
          state.txns.find((t) => t.userId === where.userId && t.sessionId === where.sessionId) ?? null,
        count: async () => 0,
      },
      rewardHold: {
        findUnique: async ({ where }: any) =>
          state.holds.find(
            (h) => h.userId === where.userId_sessionId.userId && h.sessionId === where.userId_sessionId.sessionId
          ) ?? null,
        count: async ({ where }: any) => state.holds.filter((h) => isActive(h, where)).length,
        create: async ({ data }: any) => {
          const row = { status: "HELD", ...data };
          state.holds.push(row);
          return row;
        },
        aggregate: async ({ where }: any) => {
          const rows = state.holds.filter((h) => isActive(h, where));
          return {
            _sum: {
              points: rows.reduce((s, h) => s + h.points, 0),
              cashPaise: rows.reduce((s, h) => s + h.cashPaise, 0),
            },
          };
        },
        updateMany: async ({ where, data }: any) => {
          const rows = state.holds.filter((h) => isActive(h, where));
          rows.forEach((h) => Object.assign(h, data));
          return { count: rows.length };
        },
      },
    },
  };
});

import { BbpsTxnStatus } from "../../generated/prisma/client";
import {
  createBbpsRewardHold,
  getHeldTotals,
  MAX_ACTIVE_HOLDS,
  resolveBbpsRewardHold,
} from "../../services/rewardHold.service";

const U = "user-1";

/** Mimics the app: a PENDING BbpsTransaction already exists server-side for the session (client amount is ignored). */
function hold(userId: string, input: { sessionId: string; amount?: number; billerName?: string; category?: string }) {
  if (!state.txns.some((t) => t.userId === userId && t.sessionId === input.sessionId)) {
    state.txns.push({
      userId,
      sessionId: input.sessionId,
      setuOrderId: `order-${input.sessionId}`,
      status: BbpsTxnStatus.PENDING,
      billAmount: input.amount ?? 0,
      billerName: input.billerName ?? null,
      category: input.category ?? null,
    });
  }
  return createBbpsRewardHold(userId, input);
}


describe("Rewards Wallet hold", () => {
  beforeEach(() => {
    state.holds.length = 0;
    state.txns.length = 0;
  });

  it("shows a new payment's rewards as held right away", async () => {
    const r = await hold(U, { sessionId: "s1", amount: 30000, billerName: "HDFC Credit Card", category: "Credit Card" });
    expect(r.status).toBe("HELD");
    expect(r.points).toBeGreaterThan(0);
    expect(r.cashPaise).toBeGreaterThan(0);
    const held = await getHeldTotals(U);
    expect(held).toEqual({ heldPoints: r.points, heldCashPaise: r.cashPaise });
  });

  it("is created once per session", async () => {
    const a = await hold(U, { sessionId: "s1", amount: 30000 });
    const b = await hold(U, { sessionId: "s1", amount: 30000 });
    expect(b).toMatchObject({ status: "HELD", points: a.points, cashPaise: a.cashPaise });
    expect(state.holds).toHaveLength(1);
  });

  it("Setu success releases the hold (the real credit replaces it)", async () => {
    await hold(U, { sessionId: "s1", amount: 30000 });
    await resolveBbpsRewardHold(U, "s1", BbpsTxnStatus.SUCCESS);
    expect(state.holds[0].status).toBe("RELEASED");
    expect(await getHeldTotals(U)).toEqual({ heldPoints: 0, heldCashPaise: 0 });
  });

  it("failure or refund voids only that session's hold", async () => {
    await hold(U, { sessionId: "s1", amount: 30000 });
    const keep = await hold(U, { sessionId: "s2", amount: 30000 });
    await resolveBbpsRewardHold(U, "s1", BbpsTxnStatus.FAILED);
    expect(state.holds.find((h) => h.sessionId === "s1").status).toBe("VOIDED");
    expect(await getHeldTotals(U)).toEqual({ heldPoints: keep.points, heldCashPaise: keep.cashPaise });

    await resolveBbpsRewardHold(U, "s2", BbpsTxnStatus.REFUNDED);
    expect(await getHeldTotals(U)).toEqual({ heldPoints: 0, heldCashPaise: 0 });
  });

  it("creates no hold without a matching pending transaction, and stores the Setu orderId", async () => {
    expect((await createBbpsRewardHold(U, { sessionId: "ghost", amount: 30000 })).status).toBe("NONE");
    expect(state.holds).toHaveLength(0);
    await hold(U, { sessionId: "s1", amount: 30000 });
    expect(state.holds[0].setuOrderId).toBe("order-s1");
    // The client amount is ignored: the server transaction's amount wins.
    state.holds.length = 0;
    state.txns.length = 0;
    state.txns.push({ userId: U, sessionId: "s9", setuOrderId: "o9", status: BbpsTxnStatus.PENDING, billAmount: 30000 });
    await createBbpsRewardHold(U, { sessionId: "s9", amount: 1 });
    expect(state.holds[0].amountPaise).toBe(30000 * 100);
  });

  it("a voided session can't be re-held", async () => {
    await hold(U, { sessionId: "s1", amount: 30000 });
    await resolveBbpsRewardHold(U, "s1", BbpsTxnStatus.FAILED);
    expect((await hold(U, { sessionId: "s1", amount: 30000 })).status).toBe("NONE");
  });

  it("expired holds stop counting", async () => {
    await hold(U, { sessionId: "s1", amount: 30000 });
    state.holds[0].expiresAt = new Date(Date.now() - 1000);
    expect(await getHeldTotals(U)).toEqual({ heldPoints: 0, heldCashPaise: 0 });
  });

  it("if Setu already answered, returns the real outcome instead of holding", async () => {
    state.txns.push({ userId: U, sessionId: "s1", status: BbpsTxnStatus.FAILED });
    expect((await hold(U, { sessionId: "s1", amount: 30000 })).status).toBe("NONE");

    state.txns.push({ userId: U, sessionId: "s2", status: BbpsTxnStatus.SUCCESS, rewardPoints: 250, rewardCashbackPaise: 2000 });
    expect(await hold(U, { sessionId: "s2", amount: 30000 })).toMatchObject({
      status: "CONFIRMED",
      points: 250,
      cashPaise: 2000,
    });
    expect(state.holds).toHaveLength(0);
  });

  it("caps the number of open holds and rejects bad amounts", async () => {
    for (let i = 0; i < MAX_ACTIVE_HOLDS; i++) {
      expect((await hold(U, { sessionId: `s${i}`, amount: 30000 })).status).toBe("HELD");
    }
    expect((await hold(U, { sessionId: "extra", amount: 30000 })).status).toBe("NONE");
    expect((await hold("u2", { sessionId: "x", amount: 0 })).status).toBe("NONE");
    expect((await hold("u2", { sessionId: "x", amount: 10_000_000 })).status).toBe("NONE");
  });
});
