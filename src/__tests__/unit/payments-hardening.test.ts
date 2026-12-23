import { beforeEach, describe, expect, it, vi } from "vitest";

// ── Shared in-memory wallet: real balance/idempotency logic, no network/DB ─────────────────
const w = vi.hoisted(() => {
  const state: any = { bal: {}, ledger: [] as any[] };
  const get = (u: string) => (state.bal[u] ??= { ciPoints: 0, cashPaise: 0, mainCiPoints: 0, mainCashPaise: 0 });
  class InsufficientBalanceError extends Error {
    code = "INSUFFICIENT_BALANCE";
  }
  const apply = (e: any) => {
    if (e.idempotencyKey) {
      const ex = state.ledger.find((l: any) => l.idempotencyKey === e.idempotencyKey);
      if (ex) return { duplicate: true, entry: ex, ledgerEntryId: ex.id };
    }
    const b = get(e.userId);
    const pf = e.pool === "MAIN" ? "mainCiPoints" : "ciPoints";
    const cf = e.pool === "MAIN" ? "mainCashPaise" : "cashPaise";
    if ((e.pointsDelta || 0) < 0 && b[pf] < -e.pointsDelta) throw new InsufficientBalanceError("Insufficient points");
    if ((e.cashPaiseDelta || 0) < 0 && b[cf] < -e.cashPaiseDelta) throw new InsufficientBalanceError("Insufficient cash");
    b[pf] += e.pointsDelta || 0;
    b[cf] += e.cashPaiseDelta || 0;
    const row = { id: `l${state.ledger.length + 1}`, pointsDelta: 0, cashPaiseDelta: 0, ...e };
    state.ledger.push(row);
    return { duplicate: false, entry: row, ledgerEntryId: row.id, balanceAfterPoints: b[pf] };
  };
  return { state, get, apply, InsufficientBalanceError };
});

vi.mock("../../services/wallet.service", () => ({
  InsufficientBalanceError: w.InsufficientBalanceError,
  applyEntryTx: vi.fn(async (_tx: any, e: any) => w.apply(e)),
  walletService: {
    getBalance: vi.fn(async (u: string) => {
      const b = w.get(u);
      return { ...b, cashRupees: b.cashPaise / 100, mainCashRupees: b.mainCashPaise / 100 };
    }),
    creditPoints: vi.fn(async (userId: string, n: number, txType: string, o: any = {}) => w.apply({ userId, txType, pointsDelta: n, ...o })),
    debitPoints: vi.fn(async (userId: string, n: number, txType: string, o: any = {}) => w.apply({ userId, txType, pointsDelta: -n, ...o })),
    creditCash: vi.fn(async (userId: string, n: number, txType: string, o: any = {}) => w.apply({ userId, txType, cashPaiseDelta: n, ...o })),
    debitCash: vi.fn(async (userId: string, n: number, txType: string, o: any = {}) => w.apply({ userId, txType, cashPaiseDelta: -n, ...o })),
  },
}));

// ── In-memory prisma for the Mall reservation + BBPS tests ───────────────────────────────
const db = vi.hoisted(() => ({
  products: {} as Record<string, any>,
  reservations: [] as any[],
  shares: [] as any[],
  shortfalls: [] as any[],
  txns: [] as any[],
}));

vi.mock("../../config/prisma", () => {
  const prisma: any = {
    $transaction: async (fn: any) => fn(prisma),
    product: { findUnique: async ({ where }: any) => db.products[where.id] ?? null },
    mallCashbackReservation: {
      create: async ({ data }: any) => {
        const r = { id: `res${db.reservations.length + 1}`, status: "RESERVED", razorpayOrderId: null, createdAt: new Date(), ...data };
        db.reservations.push(r);
        return { ...r };
      },
      findUnique: async ({ where }: any) => {
        const r = db.reservations.find((x) => (where.id ? x.id === where.id : x.razorpayOrderId === where.razorpayOrderId));
        return r ? { ...r } : null;
      },
      update: async ({ where, data }: any) => {
        const r = db.reservations.find((x) => x.id === where.id);
        Object.assign(r, data);
        return { ...r };
      },
    },
    mallCashbackShare: {
      findUnique: async ({ where }: any) => db.shares.find((s) => s.orderNumber === where.orderNumber) ?? null,
      upsert: async ({ where, create }: any) => {
        if (!db.shares.find((s) => s.orderNumber === where.orderNumber)) db.shares.push(create);
        return create;
      },
    },
    loyaltyLedger: {
      findUnique: async ({ where }: any) => w.state.ledger.find((l: any) => l.idempotencyKey === where.idempotencyKey) ?? null,
    },
    bbpsTransaction: {
      findUnique: async ({ where }: any) => db.txns.find((t) => t.id === where.id) ?? null,
      findFirst: async () => null,
      update: async ({ where, data }: any) => Object.assign(db.txns.find((t) => t.id === where.id), data),
      count: async () => 0,
    },
    reversalShortfall: {
      upsert: async ({ where, update, create }: any) => {
        const r = db.shortfalls.find((s) => s.refKey === where.refKey);
        if (r) return Object.assign(r, update);
        db.shortfalls.push({ pointsShort: 0, cashPaiseShort: 0, ...create });
        return create;
      },
    },
  };
  return { prisma };
});
vi.mock("../../services/profileCompletion.service", () => ({ applyRewardBoost: vi.fn(async () => 0) }));
vi.mock("../../utils/userNotifications", () => ({ createUserNotificationSafely: vi.fn() }));
vi.mock("../../services/hubble-rest.service", () => ({ HubbleRestClient: {} }));
vi.mock("../../services/hubble.service", () => ({ HubbleService: {} }));

import { RewardsCalcService } from "../../services/rewardsCalc.service";
import { isDefiniteHubbleFailure, validateHubbleOrder } from "../../controllers/hubble.controller";
import {
  assertPaidCoversQuote,
  captureMallCashbackReservation,
  computeMallTotalPaise,
  getMallCashbackUsedForOrder,
  reserveMallCashback,
  restoreMallCashbackReservation,
  UnderpaidError,
} from "../../services/mallCashback.service";
import { clawbackWalletThenMain, creditBbpsSlabRewards, reverseBbpsSlabRewards } from "../../services/billpayRewards.service";

beforeEach(() => {
  w.state.bal = {};
  w.state.ledger.length = 0;
  db.products = {};
  db.reservations.length = 0;
  db.shares.length = 0;
  db.shortfalls.length = 0;
  db.txns.length = 0;
});

describe("Hubble order validation (flag 68)", () => {
  const brand = {
    denominationType: "FIXED",
    amountRestrictions: { denominations: [250, 500, 1000], maxVouchersPerOrder: 5, minOrderAmount: 0, maxOrderAmount: 0 },
  };

  it("rejects the client amount=1 / denomination=10000 trick", () => {
    expect(validateHubbleOrder({ denomination: 10000, quantity: 1, amount: 1 }, { ...brand, amountRestrictions: { denominations: [10000] } })).toMatchObject({ ok: false });
    expect(validateHubbleOrder({ denomination: 500, quantity: 2, amount: 600 }, brand)).toMatchObject({ ok: false });
  });

  it("rejects denominations the product does not offer, bad quantities and non-integers", () => {
    expect(validateHubbleOrder({ denomination: 300, quantity: 1 }, brand).ok).toBe(false);
    expect(validateHubbleOrder({ denomination: 500, quantity: 0 }, brand).ok).toBe(false);
    expect(validateHubbleOrder({ denomination: 500, quantity: 6 }, brand).ok).toBe(false);
    expect(validateHubbleOrder({ denomination: 500.5, quantity: 1 }, brand).ok).toBe(false);
    expect(validateHubbleOrder({ denomination: 500, quantity: 1 }, null).ok).toBe(false);
  });

  it("charges 6 pts per rupee on denomination*quantity", () => {
    const r = validateHubbleOrder({ denomination: 500, quantity: 2, amount: 1000 }, brand);
    expect(r).toEqual({ ok: true, denomination: 500, quantity: 2, totalRupees: 1000, points: 6000 });
    expect(RewardsCalcService.calculateCouponPointsRequired(100)).toBe(600);
    const noAmount = validateHubbleOrder({ denomination: 250 }, brand);
    expect(noAmount).toMatchObject({ ok: true, points: 1500 });
  });

  it("only definite partner rejections are refundable", () => {
    expect(isDefiniteHubbleFailure(new Error("Hubble order API error (400): bad denomination"))).toBe(true);
    expect(isDefiniteHubbleFailure(new Error("Hubble order failed"))).toBe(true);
    expect(isDefiniteHubbleFailure(new Error("request timeout"))).toBe(false);
    expect(isDefiniteHubbleFailure(new Error("Hubble order API error (503)"))).toBe(false);
    expect(isDefiniteHubbleFailure(new Error("Hubble order API error (409)"))).toBe(false);
    expect(isDefiniteHubbleFailure(new Error("Hubble order API error (408)"))).toBe(false);
    expect(isDefiniteHubbleFailure(Object.assign(new Error("denomination not allowed"), { httpStatus: 422 }))).toBe(true);
    expect(isDefiniteHubbleFailure(Object.assign(new Error("conflict"), { httpStatus: 409 }))).toBe(false);
    expect(isDefiniteHubbleFailure(Object.assign(new Error("upstream"), { httpStatus: 500 }))).toBe(false);
    expect(isDefiniteHubbleFailure(new Error("fetch failed ECONNRESET"))).toBe(false);
  });
});

describe("Mall cashback reservation (flag 69)", () => {
  const U = "buyer";
  beforeEach(() => {
    db.products["p1"] = { price: 1000, variants: [{ id: "v1", price: 1500 }] };
    w.get(U).mainCashPaise = 50000; // ₹500
  });
  const items = [{ productId: "p1", variantId: "v1", qty: 1 }];

  it("prices the variant, caps the discount at 20%, and debits Main in the reservation", async () => {
    const q = await reserveMallCashback({ userId: U, items, wantCashback: true });
    // 20% of 1500 = 300 -> capped at ₹200
    expect(q.discountPaise).toBe(20000);
    expect(q.totalPaise).toBe(computeMallTotalPaise(1500, 11.79, 20000));
    expect(w.get(U).mainCashPaise).toBe(30000);
    expect(db.reservations).toHaveLength(1);
  });

  it("no cashback requested -> no reservation, full server total", async () => {
    const q = await reserveMallCashback({ userId: U, items, wantCashback: false });
    expect(q.reservationId).toBeNull();
    expect(q.totalPaise).toBe(Math.round((1500 + 11.79) * 100));
    expect(w.get(U).mainCashPaise).toBe(50000);
  });

  it("restores a never-captured reservation exactly once", async () => {
    const q = await reserveMallCashback({ userId: U, items, wantCashback: true });
    expect(await restoreMallCashbackReservation(q.reservationId!)).toBe(20000);
    expect(await restoreMallCashbackReservation(q.reservationId!)).toBe(0);
    expect(w.get(U).mainCashPaise).toBe(50000);
  });

  it("rejects an underpaid capture, accepts the quoted total, then splits shares for cancel restore", async () => {
    const q = await reserveMallCashback({ userId: U, items, wantCashback: true });
    db.reservations[0].razorpayOrderId = "order_1";
    await expect(
      assertPaidCoversQuote({ razorpayOrderId: "order_1", userId: U, items, paidAmountPaise: q.totalPaise - 1 })
    ).rejects.toBeInstanceOf(UnderpaidError);
    const ok = await assertPaidCoversQuote({ razorpayOrderId: "order_1", userId: U, items, paidAmountPaise: q.totalPaise });
    expect(ok.reservationId).toBe(q.reservationId);

    const cap = await captureMallCashbackReservation(ok.reservationId, [
      { order_number: "A", gross_amount: 1000 },
      { order_number: "B", gross_amount: 500 },
    ]);
    expect(cap.cashbackUsed).toBe(200);
    expect((await getMallCashbackUsedForOrder("A")) + (await getMallCashbackUsedForOrder("B"))).toBeCloseTo(200);
    // a captured reservation can no longer be restored by the expiry sweep
    expect(await restoreMallCashbackReservation(q.reservationId!)).toBe(0);
  });

  it("without a reservation the paid amount must still cover the server-priced cart", async () => {
    await expect(assertPaidCoversQuote({ razorpayOrderId: "none", userId: U, items, paidAmountPaise: 100 })).rejects.toBeInstanceOf(UnderpaidError);
  });
});

describe("BBPS rewards (flags 70, 71)", () => {
  const U = "bbps-user";
  const txn: any = {
    id: "t1", userId: U, status: "SUCCESS", setuOrderId: "ORD-1", bbpsTxnId: "TXN-1", refId: "REF-1",
    amountPaid: 601, billAmount: 601, billerName: "Utility", category: "Electricity",
    rewardTier: "S3", rewardSeq: 1, rewardPoints: 40, rewardCashbackPaise: 700,
  };

  it("retry after only the points were credited completes the cashback (no double points)", async () => {
    db.txns.push({ ...txn });
    w.state.ledger.push({ id: "pre", userId: U, idempotencyKey: "EARN_BBPS:ORD-1", pointsDelta: 40, cashPaiseDelta: 0 });
    w.get(U).ciPoints = 40;
    let released = 0;
    const r = await creditBbpsSlabRewards(txn, { releaseHold: async () => { released++; } });
    expect(w.state.ledger.filter((l: any) => l.idempotencyKey === "EARN_BBPS:ORD-1")).toHaveLength(1);
    expect(w.get(U).ciPoints).toBe(40);
    expect(w.get(U).cashPaise).toBe(700);
    expect(r.hasCashback).toBe(true);
    expect(released).toBe(1);
  });

  it("refund after the user withdrew to Main takes the rest from Main, then records a shortfall", async () => {
    w.state.ledger.push({ id: "e1", userId: U, idempotencyKey: "EARN_BBPS:ORD-1", pointsDelta: 100, cashPaiseDelta: 0 });
    w.get(U).ciPoints = 30; // 70 already withdrawn
    w.get(U).mainCiPoints = 50; // ...and 20 of that spent
    const r = await clawbackWalletThenMain({ userId: U, amount: 100, currency: "POINTS", keyBase: "DEBIT_BBPS:ORD-1", description: "x", source: "T" });
    expect(r).toEqual({ walletTaken: 30, mainTaken: 50, shortfall: 20 });
    expect(w.get(U).ciPoints).toBe(0);
    expect(w.get(U).mainCiPoints).toBe(0);
    expect(db.shortfalls).toEqual([expect.objectContaining({ userId: U, pointsShort: 20, refKey: "DEBIT_BBPS:ORD-1" })]);
    // retry is idempotent
    const again = await clawbackWalletThenMain({ userId: U, amount: 100, currency: "POINTS", keyBase: "DEBIT_BBPS:ORD-1", description: "x", source: "T" });
    expect(again.shortfall).toBe(20);
    expect(db.shortfalls).toHaveLength(1);
  });

  it("reverseBbpsSlabRewards claws back cashback from Main when the wallet is empty", async () => {
    w.state.ledger.push({ id: "e2", userId: U, idempotencyKey: "EARN_BBPS_CB:ORD-1", pointsDelta: 0, cashPaiseDelta: 700 });
    w.get(U).mainCashPaise = 700;
    await reverseBbpsSlabRewards({ ...txn, status: "REFUNDED" });
    expect(w.get(U).mainCashPaise).toBe(0);
    expect(db.shortfalls).toHaveLength(0);
  });
});
