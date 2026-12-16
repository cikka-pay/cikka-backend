import { describe, it, expect, beforeAll, beforeEach, vi } from "vitest";
import express from "express";
import request from "supertest";
import { Prisma } from "../../generated/prisma/client";

vi.mock("../../config/prisma", async () => {
  const { fakePrisma } = await import("../billpayFakePrisma");
  return { prisma: fakePrisma.prisma };
});

vi.mock("../../services/wallet.service", async () => {
  const { fakePrisma } = await import("../billpayFakePrisma");
  const apply = (sign: 1 | -1) =>
    vi.fn(async (userId: string, points: number, txType: string, opts: { idempotencyKey?: string } = {}) => {
      const existing = fakePrisma.db.ledger.find((l) => l.idempotencyKey === opts.idempotencyKey);
      if (existing) return { ledgerEntryId: existing.id, duplicate: true };
      const row = {
        id: `led-${fakePrisma.db.ledger.length + 1}`,
        userId,
        txType,
        pointsDelta: sign * points,
        cashPaiseDelta: 0,
        ...opts,
      };
      fakePrisma.db.ledger.push(row);
      return { ledgerEntryId: row.id };
    });
  const applyCash = (sign: 1 | -1) =>
    vi.fn(async (userId: string, cashPaise: number, txType: string, opts: { idempotencyKey?: string } = {}) => {
      const existing = fakePrisma.db.ledger.find((l) => l.idempotencyKey === opts.idempotencyKey);
      if (existing) return { ledgerEntryId: existing.id, duplicate: true };
      const row = {
        id: `led-${fakePrisma.db.ledger.length + 1}`,
        userId,
        txType,
        pointsDelta: 0,
        cashPaiseDelta: sign * cashPaise,
        ...opts,
      };
      fakePrisma.db.ledger.push(row);
      return { ledgerEntryId: row.id };
    });
  class InsufficientBalanceError extends Error {
    code = "INSUFFICIENT_BALANCE";
  }
  return {
    InsufficientBalanceError,
    applyEntryTx: vi.fn(async (_tx: any, e: any) => {
      const existing = fakePrisma.db.ledger.find((l) => l.idempotencyKey === e.idempotencyKey);
      if (existing) return { duplicate: true, entry: existing };
      const row = { id: `led-${fakePrisma.db.ledger.length + 1}`, pointsDelta: 0, cashPaiseDelta: 0, ...e };
      fakePrisma.db.ledger.push(row);
      return { duplicate: false, entry: row };
    }),
    walletService: {
      getBalance: vi.fn(async () => ({ ciPoints: 1e9, cashPaise: 1e9, mainCiPoints: 0, mainCashPaise: 0 })),
      creditPoints: apply(1),
      debitPoints: apply(-1),
      creditCash: applyCash(1),
      debitCash: applyCash(-1),
    },
  };
});

import { fakePrisma } from "../billpayFakePrisma";
import { walletService } from "../../services/wallet.service";
import { RewardsCalcService } from "../../services/rewardsCalc.service";
import billpayHistoryRoutes from "../../routes/billpayHistory.routes";
import { signUserToken } from "../../utils/jwt";

const app = express();
app.use(express.json());
app.use("/api/bbps", billpayHistoryRoutes);

const db = fakePrisma.db;
let aliceToken: string;
let bobToken: string;

async function seed(userId: string, orderId: string, amount: string | null) {
  return fakePrisma.prisma.bbpsTransaction.create({
    data: {
      setuOrderId: orderId,
      userId,
      billerName: "AVVNL",
      category: "Electricity",
      billAmount: amount ? new Prisma.Decimal(amount) : null,
      amountPaid: amount ? new Prisma.Decimal(amount) : null,
      status: "SUCCESS",
      paidOn: new Date("2026-11-05T08:33:27Z"),
      rawPayload: { secret: "not for clients" },
    },
  });
}

beforeAll(() => {
  process.env.JWT_USER_SECRET = process.env.JWT_USER_SECRET || "billpay-history-test-secret";
  aliceToken = signUserToken("alice");
  bobToken = signUserToken("bob");
});

beforeEach(() => {
  fakePrisma.reset();
});

describe("GET /api/bbps/history", () => {
  it("401s without a user JWT", async () => {
    const res = await request(app).get("/api/bbps/history");
    expect(res.status).toBe(401);
  });

  it("returns only the caller's payments, newest first, money as 2-decimal strings", async () => {
    await seed("alice", "ORD-A1", "601");
    await seed("bob", "ORD-B1", "99.5");
    await seed("alice", "ORD-A2", "1234.5");
    await seed("alice", "ORD-A3", null);

    const res = await request(app).get("/api/bbps/history").set("Authorization", `Bearer ${aliceToken}`);
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.history.map((h: any) => h.setuOrderId)).toEqual(["ORD-A3", "ORD-A2", "ORD-A1"]);
    expect(res.body.history[1].amountPaid).toBe("1234.50");
    expect(res.body.history[1].billAmount).toBe("1234.50");
    expect(res.body.history[2].amountPaid).toBe("601.00");
    expect(res.body.history[0].amountPaid).toBeNull();
    expect(res.body.history[2].paidOn).toBe("2026-11-05T08:33:27.000Z");
    expect(res.body.history[0]).not.toHaveProperty("rawPayload");
    expect(res.body.history[0]).not.toHaveProperty("userId");
  });

  it("caps the list at 50", async () => {
    for (let i = 0; i < 55; i++) await seed("alice", `ORD-${i}`, "10");
    const res = await request(app).get("/api/bbps/history").set("Authorization", `Bearer ${aliceToken}`);
    expect(res.body.history).toHaveLength(50);
  });
});

describe("GET /api/bbps/history/:id", () => {
  it("returns the caller's own payment", async () => {
    const tx = await seed("alice", "ORD-A1", "601");
    const res = await request(app).get(`/api/bbps/history/${tx.id}`).set("Authorization", `Bearer ${aliceToken}`);
    expect(res.status).toBe(200);
    expect(res.body.payment.id).toBe(tx.id);
    expect(res.body.payment.amountPaid).toBe("601.00");
  });

  it("404s for someone else's payment", async () => {
    const tx = await seed("alice", "ORD-A1", "601");
    const res = await request(app).get(`/api/bbps/history/${tx.id}`).set("Authorization", `Bearer ${bobToken}`);
    expect(res.status).toBe(404);
    expect(db.txns).toHaveLength(1);
  });

  it("404s for an unknown id", async () => {
    const res = await request(app).get("/api/bbps/history/nope").set("Authorization", `Bearer ${aliceToken}`);
    expect(res.status).toBe(404);
  });
});

describe("POST /api/bbps/history", () => {
  it("credits slab Cashback and CI Points once and returns rewards", async () => {
    vi.clearAllMocks();
    const expected = RewardsCalcService.calculateCikkaPayRewards("BBPS-CC-1", 5000, false);

    const res1 = await request(app)
      .post("/api/bbps/history")
      .set("Authorization", `Bearer ${aliceToken}`)
      .send({
        bbpsTxnId: "BBPS-CC-1",
        billerName: "HDFC Bank Credit Card",
        category: "Credit Card",
        amountPaid: 5000,
        billAmount: 5000,
        status: "SUCCESS",
      });

    expect(res1.status).toBe(201);
    expect(res1.body.success).toBe(true);
    expect(res1.body.rewards.ciPointsEarned).toBe(expected.ciPointsEarned);
    expect(res1.body.rewards.cashbackEarned).toBe(expected.cashbackEarned);
    expect(walletService.creditPoints).toHaveBeenCalledTimes(1);
    expect(walletService.creditCash).toHaveBeenCalledTimes(1);

    // Repeat sync with same bbpsTxnId does not double credit
    const res2 = await request(app)
      .post("/api/bbps/history")
      .set("Authorization", `Bearer ${aliceToken}`)
      .send({
        bbpsTxnId: "BBPS-CC-1",
        billerName: "HDFC Bank Credit Card",
        category: "Credit Card",
        amountPaid: 5000,
        status: "SUCCESS",
      });

    expect(res2.status).toBe(201);
    expect(res2.body.rewards.alreadyCredited).toBe(true);
    expect(walletService.creditPoints).toHaveBeenCalledTimes(1);
    expect(walletService.creditCash).toHaveBeenCalledTimes(1);
  });
});
