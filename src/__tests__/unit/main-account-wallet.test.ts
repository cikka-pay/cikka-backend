import { beforeEach, describe, expect, it, vi } from "vitest";

// ── In-memory fake of the tables the wallet / withdraw / lock logic touches ──────────────────
const db = vi.hoisted(() => {
  const state: any = { wallets: {}, ledger: [], grants: [], orders: {}, returns: [], failOrderLock: false };
  const wallet = (userId: string) => state.wallets[userId];
  const fake: any = {
    userWallet: {
      createMany: async ({ data }: any) => {
        for (const d of data) {
          state.wallets[d.userId] ??= { id: `w-${d.userId}`, userId: d.userId, ciPoints: 0, cashPaise: 0, mainCiPoints: 0, mainCashPaise: 0, version: 0 };
        }
        return { count: 0 };
      },
      findUnique: async ({ where }: any) => wallet(where.userId) ?? null,
      findUniqueOrThrow: async ({ where }: any) => {
        if (!wallet(where.userId)) throw new Error("no wallet");
        return { ...wallet(where.userId) };
      },
      updateMany: async ({ where, data }: any) => {
        const w = wallet(where.userId);
        if (!w) return { count: 0 };
        for (const f of ["ciPoints", "cashPaise", "mainCiPoints", "mainCashPaise"]) {
          if (where[f]?.gte !== undefined && w[f] < where[f].gte) return { count: 0 };
        }
        for (const f of ["ciPoints", "cashPaise", "mainCiPoints", "mainCashPaise"]) {
          if (data[f]?.increment !== undefined) w[f] += data[f].increment;
        }
        return { count: 1 };
      },
    },
    user: { findUnique: async () => ({ id: "x" }), updateMany: async () => ({ count: 1 }), create: async () => ({}) },
    loyaltyLedger: {
      findUnique: async ({ where }: any) => state.ledger.find((l: any) => l.idempotencyKey === where.idempotencyKey) ?? null,
      create: async ({ data }: any) => {
        if (data.idempotencyKey && state.ledger.some((l: any) => l.idempotencyKey === data.idempotencyKey)) {
          throw Object.assign(new Error("unique"), { code: "P2002" });
        }
        const row = { id: `l${state.ledger.length + 1}`, ...data };
        state.ledger.push(row);
        return row;
      },
    },
    orderRewardGrant: {
      findMany: async () =>
        state.grants
          .filter((g: any) => g.status === "ACTIVE")
          .map((g: any) => ({
            ...g,
            order: state.orders[g.orderId] && {
              ...state.orders[g.orderId],
              returns: state.returns.filter((r: any) => r.orderId === g.orderId && !r.isExchange && !r.settledAt && ["REQUESTED", "APPROVED"].includes(r.status)),
            },
          })),
      updateMany: async ({ where, data }: any) => {
        const g = state.grants.find((x: any) => x.id === where.id && (!where.status || x.status === where.status));
        if (!g) return { count: 0 };
        if (data.ptsConsumed) g.ptsConsumed += data.ptsConsumed.increment;
        if (data.cashPaiseConsumed) g.cashPaiseConsumed += data.cashPaiseConsumed.increment;
        return { count: 1 };
      },
      update: async ({ where, data }: any) => {
        const g = state.grants.find((x: any) => x.id === where.id);
        if (data.ptsConsumed) g.ptsConsumed += data.ptsConsumed.increment;
        if (data.cashPaiseConsumed) g.cashPaiseConsumed += data.cashPaiseConsumed.increment;
        return g;
      },
    },
    order: {
      updateMany: async ({ where }: any) => {
        if (state.failOrderLock) throw new Error("lock failed");
        const o = state.orders[where.id];
        if (o && !o.rewardLockedAt) o.rewardLockedAt = new Date();
        return { count: 1 };
      },
    },
    return: {
      count: async ({ where }: any) =>
        state.returns.filter((r: any) => r.orderId === where.orderId && !r.isExchange && !r.settledAt && ["REQUESTED", "APPROVED"].includes(r.status)).length,
    },
    $queryRaw: async () => [],
  };
  let chain: Promise<unknown> = Promise.resolve();
  const prisma: any = {
    ...fake,
    // Transactions run one at a time (stands in for the row lock a real UPDATE takes).
    $transaction: (cb: any) => {
      const run = async () => {
      const snap = structuredClone({ wallets: state.wallets, ledger: state.ledger, grants: state.grants, orders: state.orders, returns: state.returns });
      try {
        return await cb(fake);
      } catch (e) {
        Object.assign(state, snap); // roll back
        throw e;
      }
      };
      const p = chain.then(run, run);
      chain = p.catch(() => undefined);
      return p;
    },
  };
  return { state, prisma };
});

vi.mock("../../config/prisma", () => ({ prisma: db.prisma }));

import { WalletTxType } from "../../generated/prisma/client";
import { walletService } from "../../services/wallet.service";
import { RewardLockAckRequiredError, withdrawToMain } from "../../services/mainAccount.service";
import { getReturnWindowDays, isOrderProtected, planWithdrawal } from "../../services/orderRewardLock.service";

const U = "u1";
const day = 86_400_000;
const mkOrder = (id: string, over: any = {}) => ({
  id, orderNumber: `ORD-${id}`, status: "SHIPPED", deliveredAt: null, updatedAt: new Date(), rewardLockedAt: null, items: [], ...over,
});
const mkGrant = (orderId: string, pts: number, cash: number, createdAt: number) => ({
  id: `g-${orderId}`, userId: U, orderId, ptsGranted: pts, cashPaiseGranted: cash, ptsConsumed: 0, cashPaiseConsumed: 0, status: "ACTIVE", createdAt: new Date(createdAt),
});

beforeEach(() => {
  db.state.wallets = { [U]: { id: "w1", userId: U, ciPoints: 1000, cashPaise: 5000, mainCiPoints: 0, mainCashPaise: 0, version: 0 } };
  db.state.ledger = [];
  db.state.grants = [];
  db.state.orders = {};
  db.state.returns = [];
  db.state.failOrderLock = false;
});

describe("withdraw Rewards Wallet -> Main Account", () => {
  it("moves CI points within the free balance and locks nothing", async () => {
    db.state.orders.o1 = mkOrder("o1");
    db.state.grants.push(mkGrant("o1", 300, 0, 1));
    const r = await withdrawToMain({ userId: U, currency: "POINTS", amount: 700, idempotencyKey: "k-points-1" });
    expect(r.wallet.ciPoints).toBe(300);
    expect(r.main.ciPoints).toBe(700);
    expect(r.lockedOrders).toEqual([]);
    expect(db.state.orders.o1.rewardLockedAt).toBeNull();
    expect(db.state.ledger).toHaveLength(2);
    expect(db.state.ledger.map((l: any) => l.pool).sort()).toEqual(["MAIN", "WALLET"]);
    expect(db.state.ledger.every((l: any) => l.txType === WalletTxType.WITHDRAW_TO_MAIN_POINTS)).toBe(true);
  });

  it("moves cashback (paise) to main cash", async () => {
    const r = await withdrawToMain({ userId: U, currency: "CASH", amount: 2000, idempotencyKey: "k-cash-1" });
    expect(r.wallet.cashPaise).toBe(3000);
    expect(r.main.cashPaise).toBe(2000);
    expect(db.state.ledger[0].txType).toBe(WalletTxType.WITHDRAW_TO_MAIN_CASH);
  });

  it("rejects non-integer / non-positive amounts and amounts above the balance", async () => {
    await expect(withdrawToMain({ userId: U, currency: "POINTS", amount: 1.5, idempotencyKey: "k-x-1234" })).rejects.toThrow();
    await expect(withdrawToMain({ userId: U, currency: "POINTS", amount: 0, idempotencyKey: "k-x-1234" })).rejects.toThrow();
    await expect(withdrawToMain({ userId: U, currency: "POINTS", amount: 1001, idempotencyKey: "k-x-1234" })).rejects.toThrow(/Insufficient/);
    expect(db.state.wallets[U].ciPoints).toBe(1000);
  });

  it("requires acknowledgement when the amount exceeds the free balance, and changes nothing", async () => {
    db.state.orders.o1 = mkOrder("o1");
    db.state.grants.push(mkGrant("o1", 800, 0, 1));
    // free = 1000 - 800 = 200; asking 500 eats 300 of o1
    const err: any = await withdrawToMain({ userId: U, currency: "POINTS", amount: 500, idempotencyKey: "k-ack-1234" }).catch((e) => e);
    expect(err).toBeInstanceOf(RewardLockAckRequiredError);
    expect(err.freeWithdrawable).toBe(200);
    expect(err.affectedOrders).toEqual([{ orderId: "o1", orderNumber: "ORD-o1", points: 300 }]);
    expect(db.state.wallets[U].ciPoints).toBe(1000);
    expect(db.state.wallets[U].mainCiPoints).toBe(0);
    expect(db.state.orders.o1.rewardLockedAt).toBeNull();
  });

  it("with ack consumes protected grants oldest-first and locks ONLY the consumed orders", async () => {
    for (const id of ["o1", "o2", "o3"]) db.state.orders[id] = mkOrder(id);
    db.state.grants.push(mkGrant("o1", 300, 0, 1), mkGrant("o2", 300, 0, 2), mkGrant("o3", 300, 0, 3));
    // free = 1000 - 900 = 100; withdraw 500 -> 400 excess: o1 fully (300) + 100 of o2; o3 untouched
    const r = await withdrawToMain({ userId: U, currency: "POINTS", amount: 500, acknowledgeLock: true, idempotencyKey: "k-ack-ok-1" });
    expect(r.lockedOrders).toEqual(["ORD-o1", "ORD-o2"]);
    expect(db.state.orders.o1.rewardLockedAt).toBeTruthy();
    expect(db.state.orders.o2.rewardLockedAt).toBeTruthy();
    expect(db.state.orders.o3.rewardLockedAt).toBeNull();
    expect(db.state.grants.map((g: any) => g.ptsConsumed)).toEqual([300, 100, 0]);
    expect(r.main.ciPoints).toBe(500);
  });

  it("a lock failure fails the whole withdrawal (flag 59)", async () => {
    db.state.orders.o1 = mkOrder("o1");
    db.state.grants.push(mkGrant("o1", 1000, 0, 1));
    db.state.failOrderLock = true;
    await expect(
      withdrawToMain({ userId: U, currency: "POINTS", amount: 400, acknowledgeLock: true, idempotencyKey: "k-fail-123" })
    ).rejects.toThrow("lock failed");
    expect(db.state.wallets[U].ciPoints).toBe(1000);
    expect(db.state.wallets[U].mainCiPoints).toBe(0);
    expect(db.state.ledger).toHaveLength(0);
    expect(db.state.grants[0].ptsConsumed).toBe(0);
  });

  it("an open return holds the order's rewards: not free, not consumable, withdrawal refused (flag 74)", async () => {
    db.state.orders.o1 = mkOrder("o1", { status: "DELIVERED", deliveredAt: new Date(Date.now() - 1 * day) });
    db.state.grants.push(mkGrant("o1", 800, 0, 1));
    db.state.returns.push({ id: "r1", orderId: "o1", isExchange: false, settledAt: null, status: "REQUESTED" });
    // balance 1000, 800 held => only 200 withdrawable, even with acknowledgeLock
    await expect(withdrawToMain({ userId: U, currency: "POINTS", amount: 500, acknowledgeLock: true, idempotencyKey: "k-held-123" })).rejects.toThrow(/held while a return is open/);
    expect(db.state.wallets[U].ciPoints).toBe(1000);
    expect(db.state.orders.o1.rewardLockedAt).toBeNull();
    const ok = await withdrawToMain({ userId: U, currency: "POINTS", amount: 200, idempotencyKey: "k-held-456" });
    expect(ok.lockedOrders).toEqual([]);
    expect(db.state.grants[0].ptsConsumed).toBe(0);
    // once the return is settled the hold is released
    db.state.returns[0].settledAt = new Date();
    const r2 = await withdrawToMain({ userId: U, currency: "POINTS", amount: 300, acknowledgeLock: true, idempotencyKey: "k-held-789" });
    expect(r2.lockedOrders).toEqual(["ORD-o1"]);
  });

  it("is idempotent: a repeated key is reported as duplicate and moves nothing", async () => {
    await withdrawToMain({ userId: U, currency: "POINTS", amount: 100, idempotencyKey: "k-idem-123" });
    const again = await withdrawToMain({ userId: U, currency: "POINTS", amount: 100, idempotencyKey: "k-idem-123" });
    expect(again.duplicate).toBe(true);
    expect(db.state.wallets[U].ciPoints).toBe(900);
    expect(db.state.wallets[U].mainCiPoints).toBe(100);
  });

  it("ignores grants of orders that are no longer protected (delivered past the window / already locked)", async () => {
    db.state.orders.old = mkOrder("old", { status: "DELIVERED", deliveredAt: new Date(Date.now() - 20 * day) });
    db.state.orders.lck = mkOrder("lck", { rewardLockedAt: new Date() });
    db.state.grants.push(mkGrant("old", 500, 0, 1), mkGrant("lck", 500, 0, 2));
    const r = await withdrawToMain({ userId: U, currency: "POINTS", amount: 1000, idempotencyKey: "k-free-all1" });
    expect(r.lockedOrders).toEqual([]);
  });
});

describe("wallet applyEntry atomicity", () => {
  it("two concurrent debits can never overdraw: exactly one succeeds", async () => {
    db.state.wallets[U].ciPoints = 100;
    const attempt = (key: string) =>
      walletService.debitPoints(U, 80, WalletTxType.REDEEM_REWARD, { idempotencyKey: key, skipNotification: true });
    const results = await Promise.allSettled([attempt("a-1"), attempt("a-2")]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(results.filter((r) => r.status === "rejected")).toHaveLength(1);
    expect(db.state.wallets[U].ciPoints).toBe(20);
  });

  it("spends from / credits the Main pool when pool=MAIN and never touches the wallet balance", async () => {
    await walletService.creditPoints(U, 50, WalletTxType.EARN_SIGNUP, { pool: "MAIN", skipNotification: true });
    expect(db.state.wallets[U].mainCiPoints).toBe(50);
    expect(db.state.wallets[U].ciPoints).toBe(1000);
    await expect(
      walletService.debitPoints(U, 60, WalletTxType.REDEEM_REWARD, { pool: "MAIN", skipNotification: true })
    ).rejects.toThrow(/Insufficient CI Points in Main Account/);
    await walletService.debitPoints(U, 50, WalletTxType.REDEEM_REWARD, { pool: "MAIN", skipNotification: true });
    expect(db.state.wallets[U].mainCiPoints).toBe(0);
  });

  it("returns duplicate:true for a repeated idempotency key (also when the race surfaces as P2002)", async () => {
    const first = await walletService.creditPoints(U, 10, WalletTxType.EARN_ADMIN, { idempotencyKey: "dup-1", skipNotification: true });
    const second = await walletService.creditPoints(U, 10, WalletTxType.EARN_ADMIN, { idempotencyKey: "dup-1", skipNotification: true });
    expect(second.duplicate).toBe(true);
    expect(second.ledgerEntryId).toBe(first.ledgerEntryId);
    expect(db.state.wallets[U].ciPoints).toBe(1010);
  });
});

describe("per-order lock helpers", () => {
  it("planWithdrawal uses free balance first, then FIFO", () => {
    const grants = [
      { grantId: "a", orderId: "a", orderNumber: "A", unconsumedPoints: 100, unconsumedCashPaise: 0 },
      { grantId: "b", orderId: "b", orderNumber: "B", unconsumedPoints: 100, unconsumedCashPaise: 0 },
    ];
    expect(planWithdrawal("POINTS", 50, 300, grants).consumption).toEqual([]); // free = 100
    const p = planWithdrawal("POINTS", 250, 300, grants);
    expect(p.freeWithdrawable).toBe(100);
    expect(p.consumption.map((c) => [c.orderId, c.amount])).toEqual([["a", 100], ["b", 50]]);
  });

  it("getReturnWindowDays uses product policy, else 7", () => {
    expect(getReturnWindowDays({ items: [] })).toBe(7);
    expect(getReturnWindowDays({ items: [{ product: { returnPolicy: "15_DAY_RETURN" } }, { product: { returnPolicy: "7_DAY_RETURN" } }] })).toBe(15);
    expect(getReturnWindowDays({ items: [{ product: { returnPolicy: "NON_RETURNABLE" } }] })).toBe(0);
  });

  it("isOrderProtected: in transit, delivered in window, past window, locked, EXCHANGE counts as delivered, no sliding updatedAt fallback", () => {
    const now = new Date();
    expect(isOrderProtected({ status: "PACKED" as any })).toBe(true);
    expect(isOrderProtected({ status: "DELIVERED" as any, deliveredAt: new Date(now.getTime() - 3 * day) })).toBe(true);
    expect(isOrderProtected({ status: "DELIVERED" as any, deliveredAt: new Date(now.getTime() - 9 * day) })).toBe(false);
    // unknown delivery date stays protected (conservative); updatedAt never slides the window
    expect(isOrderProtected({ status: "DELIVERED" as any, deliveredAt: null, updatedAt: new Date(now.getTime() - 9 * day) })).toBe(true);
    expect(isOrderProtected({ status: "EXCHANGE" as any, deliveredAt: new Date(now.getTime() - 3 * day) })).toBe(true);
    expect(isOrderProtected({ status: "EXCHANGE" as any, deliveredAt: new Date(now.getTime() - 9 * day) })).toBe(false);
    expect(isOrderProtected({ status: "SHIPPED" as any, rewardLockedAt: now })).toBe(false);
    expect(isOrderProtected({ status: "CANCELLED" as any })).toBe(false);
  });
});
