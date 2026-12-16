import { beforeEach, describe, expect, it, vi } from "vitest";

const s = vi.hoisted(() => ({ grant: null as any, wallet: { ciPoints: 0, cashPaise: 0 }, entries: [] as any[] }));

vi.mock("../../config/prisma", () => {
  const tx = {
    orderRewardGrant: {
      findUnique: async () => s.grant,
      updateMany: async ({ where, data }: any) => {
        if (!s.grant || s.grant.status !== where.status) return { count: 0 };
        Object.assign(s.grant, data);
        return { count: 1 };
      },
      update: async ({ data }: any) => {
        s.grant.ptsUnrecovered += data.ptsUnrecovered.increment;
        s.grant.cashPaiseUnrecovered += data.cashPaiseUnrecovered.increment;
      },
    },
    userWallet: { findUnique: async () => s.wallet },
  };
  return { prisma: { ...tx, $transaction: async (fn: any) => fn(tx), loyaltyLedger: { findMany: async () => [] } } };
});
vi.mock("../../services/wallet.service", () => ({
  walletService: {},
  applyEntryTx: async (_tx: any, input: any) => {
    s.entries.push(input);
    if (input.pointsDelta) s.wallet.ciPoints += input.pointsDelta;
    if (input.cashPaiseDelta) s.wallet.cashPaise += input.cashPaiseDelta;
  },
}));

import { reverseMallPurchaseRewards } from "../../services/orderRewardsReversal.service";

const order = { id: "o1", orderNumber: "order_X-1", userId: "u1", totalAmount: 500 };

describe("reward clawback on reversal (grant based)", () => {
  beforeEach(() => {
    s.entries = [];
    s.wallet = { ciPoints: 1000, cashPaise: 1000 };
    s.grant = { status: "ACTIVE", ptsGranted: 100, ptsConsumed: 0, cashPaiseGranted: 200, cashPaiseConsumed: 0, ptsUnrecovered: 0, cashPaiseUnrecovered: 0 };
  });

  it("claws back this order's untouched points and cashback and closes the grant", async () => {
    const r = await reverseMallPurchaseRewards(order, "RETURN:r1");
    expect(r.pointsReversed).toBe(100);
    expect(r.cashbackReversed).toBe(2);
    expect(s.wallet).toEqual({ ciPoints: 900, cashPaise: 800 });
    expect(s.entries.map((e) => e.idempotencyKey)).toEqual(["REWARD_CLAWBACK_PTS:RETURN:r1", "REWARD_CLAWBACK_CASH:RETURN:r1"]);
    expect(s.grant.status).toBe("REVERSED");
  });

  it("only takes the untouched part when some was already withdrawn to Main", async () => {
    s.grant.ptsConsumed = 60;
    const r = await reverseMallPurchaseRewards(order, "RETURN:r1");
    expect(r.pointsReversed).toBe(40);
  });

  it("is idempotent", async () => {
    await reverseMallPurchaseRewards(order, "RETURN:r1");
    const again = await reverseMallPurchaseRewards(order, "RETURN:r1");
    expect(again.pointsReversed).toBe(0);
    expect(s.wallet.ciPoints).toBe(900);
  });

  it("records an unrecovered shortfall instead of forgiving it, without throwing", async () => {
    s.wallet = { ciPoints: 30, cashPaise: 0 };
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const r = await reverseMallPurchaseRewards(order, "RETURN:r1");
    expect(r.pointsReversed).toBe(30);
    expect(r.pointsShortfall).toBe(70);
    expect(r.cashShortfallPaise).toBe(200);
    expect(s.grant.ptsUnrecovered).toBe(70);
    expect(s.grant.cashPaiseUnrecovered).toBe(200);
    expect(err.mock.calls.some((c) => String(c[0]).includes("[ALERT]"))).toBe(true);
    err.mockRestore();
  });
});
