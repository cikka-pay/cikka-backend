import { describe, it, expect, vi, beforeEach } from "vitest";

const db = vi.hoisted(() => {
  const cache = { findUnique: vi.fn(), findMany: vi.fn(), create: vi.fn(), update: vi.fn(), updateMany: vi.fn() };
  const log = { create: vi.fn().mockResolvedValue({}), count: vi.fn(), groupBy: vi.fn() };
  const bbps = { count: vi.fn(), findMany: vi.fn() };
  const prisma: any = { cardBillCache: cache, billFetchLog: log, bbpsTransaction: bbps };
  prisma.$transaction = vi.fn(async (fn: any) => fn(prisma));
  return { cache, log, bbps, prisma };
});
vi.mock("../../config/prisma", () => ({ prisma: db.prisma }));
vi.mock("../../services/billpaySession.service", () => ({ fetchCardBillService: vi.fn() }));

import {
  ladderCooldownMs, evaluateEligibility, minusPayment, isDeadCard, computeRewardMultiplier, streakMultiplier,
  projectedStreak, computeRatio, fetchCardBillWithPolicy, applyCardPaymentToCache, isZeroFetchCategory,
} from "../../services/cardBillCache.service";
import { decideBbpsReward } from "../../services/billpayRewards.service";

const H = 3600_000, D = 24 * H;
const now = new Date("2026-12-20T10:00:00Z");
const row = (o: any = {}) => ({
  id: "c1", userId: "u", cardKey: "AXIS:1234", billerId: "AXIS", last4: "1234", billAmount: 5000, minDue: 500,
  dueDate: null, billDate: null, billNumber: null, customerName: null, lastFetchedAt: null, fetchCount: 0,
  nextFetchAt: null, lastPaidAt: null, lastPaidTxnId: null, streakCount: 0, lastStreakMonth: null, createdAt: new Date("2026-12-01"), ...o,
});
const body = { billerId: "AXIS", last4: "1234" };

beforeEach(() => { Object.values(db.cache).forEach((f) => f.mockReset()); db.log.create.mockClear(); });

describe("ladder", () => {
  it("cooldown table", () => {
    expect([1, 2, 3, 4].map(ladderCooldownMs)).toEqual([24 * H, 72 * H, 5 * D, 10 * D]);
    expect(ladderCooldownMs(5)).toBeNull();
    expect(ladderCooldownMs(9)).toBeNull();
  });
  it("exhausted / cooldown / ok", () => {
    const old = new Date(now.getTime() - 40 * D);
    expect(evaluateEligibility(row({ fetchCount: 5, lastFetchedAt: old }), now).reason).toBe("LADDER_EXHAUSTED");
    const cd = evaluateEligibility(row({ fetchCount: 1, lastFetchedAt: new Date(now.getTime() - 2 * H), nextFetchAt: new Date(now.getTime() + 22 * H) }), now);
    expect(cd).toMatchObject({ canFetch: false, reason: "COOLDOWN", step: 2 });
    expect(evaluateEligibility(row({ fetchCount: 1, lastFetchedAt: old, nextFetchAt: new Date(now.getTime() - 1) }), now).canFetch).toBe(true);
    expect(evaluateEligibility(null, now)).toMatchObject({ canFetch: true, step: 1 });
  });
  it("dead card guard only affects BACKGROUND", () => {
    const dead = row({ createdAt: new Date(now.getTime() - 70 * D) });
    expect(isDeadCard(dead, now)).toBe(true);
    expect(isDeadCard(row({ lastPaidAt: new Date(now.getTime() - 10 * D), createdAt: new Date("2020-01-01") }), now)).toBe(false);
    expect(evaluateEligibility(dead, now, "BACKGROUND").reason).toBe("DEAD_CARD");
    expect(evaluateEligibility(dead, now, "MANUAL").canFetch).toBe(true);
  });
});

describe("fetchCardBillWithPolicy", () => {
  it("30 min lock returns cache with no Setu call and no count", async () => {
    db.cache.findUnique.mockResolvedValue(row({ fetchCount: 1, lastFetchedAt: new Date(now.getTime() - 10 * 60_000), nextFetchAt: new Date(now.getTime() + 23 * H) }));
    const setu = vi.fn();
    const r: any = await fetchCardBillWithPolicy("u", body, "MANUAL", { setuFetch: setu, now: () => now });
    expect(setu).not.toHaveBeenCalled();
    expect(db.cache.updateMany).not.toHaveBeenCalled();
    expect(r).toMatchObject({ http: 200, cached: true });
    expect(r.bill.billAmount).toBe(5000);
    expect(db.log.create.mock.calls[0][0].data.outcome).toBe("CACHE_HIT");
  });
  it("cooldown returns 429 shape", async () => {
    const next = new Date(now.getTime() + 20 * H);
    db.cache.findUnique.mockResolvedValue(row({ fetchCount: 1, lastFetchedAt: new Date(now.getTime() - 4 * H), nextFetchAt: next }));
    const setu = vi.fn();
    const r: any = await fetchCardBillWithPolicy("u", body, "MANUAL", { setuFetch: setu, now: () => now });
    expect(setu).not.toHaveBeenCalled();
    expect(r).toMatchObject({ http: 429, code: "FETCH_COOLDOWN", nextFetchAt: next.toISOString() });
    expect(r.bill).not.toBeNull();
    expect(r.eligibility.reason).toBe("COOLDOWN");
  });
  it("allowed fetch calls Setu once, stores bill, counts it", async () => {
    db.cache.findUnique.mockResolvedValueOnce(null).mockResolvedValue(row({ fetchCount: 1, lastFetchedAt: now }));
    db.cache.create.mockResolvedValue({});
    db.cache.update.mockResolvedValue({});
    const setu = vi.fn().mockResolvedValue({ status: "SUCCESS", billAmount: "1,234.50", minDue: "100", dueDate: "2026-12-28" });
    const r: any = await fetchCardBillWithPolicy("u", { ...body, cardId: "x" }, "ADD_CARD", { setuFetch: setu, now: () => now });
    expect(setu).toHaveBeenCalledTimes(1);
    expect(db.cache.create.mock.calls[0][0].data).toMatchObject({ fetchCount: 1, cardKey: "AXIS:1234" });
    expect(db.cache.update.mock.calls[0][0].data).toMatchObject({ billAmount: 1234.5, minDue: 100, lastFetchedAt: now });
    expect(db.log.create.mock.calls[0][0].data.outcome).toBe("SETU_CALL");
    expect(r.http).toBe(200);
  });
  it("NO_BILL_DUE is stored as 0 and counts", async () => {
    db.cache.findUnique.mockResolvedValue(row());
    db.cache.updateMany.mockResolvedValue({ count: 1 });
    const setu = vi.fn().mockResolvedValue({ status: "NO_BILL_DUE" });
    await fetchCardBillWithPolicy("u", body, "MANUAL", { setuFetch: setu, now: () => now });
    expect(db.cache.update.mock.calls[0][0].data).toMatchObject({ billAmount: 0, lastFetchedAt: now });
  });
});

describe("minus logic", () => {
  it("max(0)", () => {
    expect(minusPayment({ billAmount: 5000, minDue: 500 }, 600)).toEqual({ billAmount: 4400, minDue: 0 });
    expect(minusPayment({ billAmount: 100, minDue: 50 }, 600)).toEqual({ billAmount: 0, minDue: 0 });
  });
  it("applies once per txn, resets ladder, updates streak", async () => {
    let state: any = row({ fetchCount: 3, nextFetchAt: new Date(now.getTime() + D), lastStreakMonth: "2026-11", streakCount: 1 });
    db.cache.findMany.mockResolvedValue([state]);
    db.cache.findUnique.mockImplementation(async () => state);
    db.cache.update.mockImplementation(async ({ data }: any) => { state = { ...state, ...data }; return state; });
    const p = { userId: "u", txnId: "t1", billerId: "AXIS", category: "Credit Card", amountPaid: 600, paidAt: now };
    expect((await applyCardPaymentToCache(p)).applied).toBe(true);
    expect(state).toMatchObject({ billAmount: 4400, minDue: 0, fetchCount: 0, nextFetchAt: null, streakCount: 2, lastStreakMonth: "2026-12" });
    expect((await applyCardPaymentToCache(p)).applied).toBe(false);
    expect(state.billAmount).toBe(4400);
  });
  it("ignores non card-bill categories", async () => {
    expect((await applyCardPaymentToCache({ userId: "u", txnId: "t", billerId: "AXIS", category: "Electricity", amountPaid: 5 })).applied).toBe(false);
    expect(isZeroFetchCategory("Mobile Prepaid")).toBe(true);
    expect(isZeroFetchCategory("Credit Card")).toBe(false);
  });
});

describe("boosts", () => {
  it("golden hour only on primary and 0..6 days", () => {
    expect(computeRewardMultiplier({ isPrimary: true, dueDaysLeft: 3, streak: 1 }).total).toBe(1.1);
    expect(computeRewardMultiplier({ isPrimary: true, dueDaysLeft: 0, streak: 1 }).total).toBe(1.1);
    expect(computeRewardMultiplier({ isPrimary: true, dueDaysLeft: 7, streak: 1 }).total).toBe(1);
    expect(computeRewardMultiplier({ isPrimary: true, dueDaysLeft: -1, streak: 1 }).total).toBe(1);
    expect(computeRewardMultiplier({ isPrimary: false, dueDaysLeft: 3, streak: 1 }).total).toBe(1);
  });
  it("streak table and combined cap", () => {
    expect([1, 2, 3, 4, 9].map(streakMultiplier)).toEqual([1, 1.05, 1.1, 1.15, 1.15]);
    expect(computeRewardMultiplier({ isPrimary: true, dueDaysLeft: 2, streak: 4 }).total).toBe(1.25);
    expect(computeRewardMultiplier({ isPrimary: false, dueDaysLeft: 2, streak: 3 }).total).toBe(1.1);
  });
  it("streak progression is IST-month based and idempotent", () => {
    expect(projectedStreak(2, "2026-12", now).streakCount).toBe(2);
    expect(projectedStreak(2, "2026-11", now).streakCount).toBe(3);
    expect(projectedStreak(5, "2026-09", now).streakCount).toBe(1);
    expect(projectedStreak(1, "2026-12", new Date("2027-01-01T00:00:00Z")).streakCount).toBe(2);
  });
  const base = { isUtility: false, priorMicroRewardedCount: 0, canonicalKey: "k" };
  it("boost applies to FULL/TIER1 only, never NONE/MICRO_CAP", () => {
    const plain = decideBbpsReward({ ...base, amount: 5000, priorSameBillCount: 0 });
    const boosted = decideBbpsReward({ ...base, amount: 5000, priorSameBillCount: 0, multiplier: 1.1 });
    expect(boosted.points).toBe(Math.round(plain.points * 1.1));
    expect(decideBbpsReward({ ...base, amount: 5000, priorSameBillCount: 1, multiplier: 1.1 }).points).toBe(17);
    expect(decideBbpsReward({ ...base, amount: 5000, priorSameBillCount: 3, multiplier: 1.25 })).toMatchObject({ tier: "NONE", points: 0, cashbackPaise: 0 });
    expect(decideBbpsReward({ ...base, amount: 40, priorSameBillCount: 0, priorMicroRewardedCount: 2, multiplier: 1.25 })).toMatchObject({ tier: "MICRO_CAP", points: 0 });
  });
});

describe("ratio", () => {
  it("computes and alerts above 4.0", () => {
    expect(computeRatio(40, 10)).toEqual({ ratio: 4, alert: false });
    expect(computeRatio(41, 10)).toEqual({ ratio: 4.1, alert: true });
    expect(computeRatio(0, 0)).toEqual({ ratio: 0, alert: false });
    expect(computeRatio(3, 0).alert).toBe(true);
  });
});
