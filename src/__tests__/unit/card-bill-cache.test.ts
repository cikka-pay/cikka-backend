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
  expectedNextBillAt, evaluateEligibility, minusPayment, isDeadCard, computeRewardMultiplier, streakMultiplier,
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

describe("cycle policy (no manual fetch)", () => {
  const billed = (o: any = {}) => row({ lastFetchedAt: new Date(now.getTime() - 5 * D), billDate: new Date("2026-12-07"), dueDate: new Date("2026-12-27"), ...o });
  it("next bill is expected one month after the bill date, never earlier than tomorrow", () => {
    expect(expectedNextBillAt({ billDate: new Date("2026-12-07"), dueDate: null }, now)?.toISOString().slice(0, 10)).toBe("2027-01-07");
    expect(expectedNextBillAt({ billDate: null, dueDate: new Date("2026-12-27") }, now)?.toISOString().slice(0, 10)).toBe("2027-01-07");
    expect(expectedNextBillAt({ billDate: new Date("2026-01-31"), dueDate: null }, now)!.getTime()).toBe(now.getTime() + D);
    expect(expectedNextBillAt({ billDate: null, dueDate: null }, now)).toBeNull();
  });
  it("ADD_CARD fetches only when no bill exists yet; a re-add is served from cache", () => {
    expect(evaluateEligibility(null, now, "ADD_CARD").canFetch).toBe(true);
    expect(evaluateEligibility(billed(), now, "ADD_CARD")).toMatchObject({ canFetch: false, reason: "CYCLE_LOCKED" });
    expect(evaluateEligibility(row({ fetchCount: 3 }), now, "ADD_CARD").reason).toBe("RETRY_LIMIT");
  });
  it("AUTO needs consent and the expected bill date", () => {
    const next = new Date(now.getTime() - 1);
    expect(evaluateEligibility(billed({ nextFetchAt: next }), now, "AUTO").reason).toBe("NO_CONSENT");
    expect(evaluateEligibility(billed({ autoFetchConsent: true, nextFetchAt: new Date(now.getTime() + D) }), now, "AUTO").reason).toBe("NOT_DUE_YET");
    expect(evaluateEligibility(billed({ autoFetchConsent: true, nextFetchAt: next }), now, "AUTO").canFetch).toBe(true);
    expect(evaluateEligibility(billed({ autoFetchConsent: true, nextFetchAt: next, fetchCount: 5 }), now, "AUTO").reason).toBe("RETRY_LIMIT");
  });
  it("dead card guard and BACKGROUND refusal", () => {
    const dead = billed({ autoFetchConsent: true, nextFetchAt: new Date(now.getTime() - 1), createdAt: new Date(now.getTime() - 70 * D) });
    expect(isDeadCard(dead, now)).toBe(true);
    expect(isDeadCard(row({ lastPaidAt: new Date(now.getTime() - 10 * D), createdAt: new Date("2020-01-01") }), now)).toBe(false);
    expect(evaluateEligibility(dead, now, "AUTO").reason).toBe("DEAD_CARD");
    expect(evaluateEligibility(null, now, "BACKGROUND").canFetch).toBe(false);
  });
});

describe("fetchCardBillWithPolicy", () => {
  it("a re-add returns the cached cycle bill with no Setu call", async () => {
    db.cache.findUnique.mockResolvedValue(row({ lastFetchedAt: new Date(now.getTime() - 10 * 60_000) }));
    const setu = vi.fn();
    const r: any = await fetchCardBillWithPolicy("u", body, "ADD_CARD", { setuFetch: setu, now: () => now });
    expect(setu).not.toHaveBeenCalled();
    expect(db.cache.updateMany).not.toHaveBeenCalled();
    expect(r).toMatchObject({ http: 200, cached: true });
    expect(r.bill.billAmount).toBe(5000);
    expect(db.log.create.mock.calls[0][0].data.outcome).toBe("CACHE_HIT");
  });
  it("AUTO before the next bill is due never calls Setu", async () => {
    db.cache.findUnique.mockResolvedValue(row({ autoFetchConsent: true, lastFetchedAt: new Date(now.getTime() - 4 * D), nextFetchAt: new Date(now.getTime() + 20 * D) }));
    const setu = vi.fn();
    const r: any = await fetchCardBillWithPolicy("u", body, "AUTO", { setuFetch: setu, now: () => now });
    expect(setu).not.toHaveBeenCalled();
    expect(r.cached).toBe(true);
    expect(r.eligibility.reason).toBe("NOT_DUE_YET");
  });
  it("AUTO with no new bill keeps the old bill and retries tomorrow", async () => {
    const old = row({ autoFetchConsent: true, billNumber: "B1", lastFetchedAt: new Date(now.getTime() - 30 * D), nextFetchAt: new Date(now.getTime() - 1) });
    db.cache.findUnique.mockResolvedValue(old);
    db.cache.updateMany.mockResolvedValue({ count: 1 });
    db.cache.update.mockResolvedValue({});
    const setu = vi.fn().mockResolvedValue({ status: "SUCCESS", billAmount: "5000", billNumber: "B1", dueDate: "2026-12-27" });
    await fetchCardBillWithPolicy("u", body, "AUTO", { setuFetch: setu, now: () => now });
    expect(setu).toHaveBeenCalledTimes(1);
    const d = db.cache.update.mock.calls[0][0].data;
    expect(d).toMatchObject({ fetchCount: 1 });
    expect(d.billAmount).toBeUndefined();
    expect(d.nextFetchAt.getTime()).toBe(now.getTime() + D);
  });
  it("AUTO with a new bill stores it and schedules the next cycle", async () => {
    db.cache.findUnique.mockResolvedValue(row({ autoFetchConsent: true, billNumber: "B1", lastFetchedAt: new Date(now.getTime() - 30 * D), nextFetchAt: new Date(now.getTime() - 1) }));
    db.cache.updateMany.mockResolvedValue({ count: 1 });
    db.cache.update.mockResolvedValue({});
    const setu = vi.fn().mockResolvedValue({ status: "SUCCESS", billAmount: "7,000", billNumber: "B2", billDate: "2027-01-07", dueDate: "2027-01-27" });
    await fetchCardBillWithPolicy("u", body, "AUTO", { setuFetch: setu, now: () => now });
    const d = db.cache.update.mock.calls[0][0].data;
    expect(d).toMatchObject({ billAmount: 7000, billNumber: "B2", fetchCount: 0, lastFetchedAt: now });
    expect(d.nextFetchAt.toISOString().slice(0, 10)).toBe("2027-02-07");
  });
  it("allowed first fetch calls Setu once, stores the bill and schedules the next one", async () => {
    db.cache.findUnique.mockResolvedValueOnce(null).mockResolvedValue(row({ lastFetchedAt: now }));
    db.cache.create.mockResolvedValue({});
    db.cache.update.mockResolvedValue({});
    const setu = vi.fn().mockResolvedValue({ status: "SUCCESS", billAmount: "1,234.50", minDue: "100", dueDate: "2026-12-28" });
    const r: any = await fetchCardBillWithPolicy("u", { ...body, cardId: "x", autoFetchConsent: true }, "ADD_CARD", { setuFetch: setu, now: () => now });
    expect(setu).toHaveBeenCalledTimes(1);
    expect(db.cache.create.mock.calls[0][0].data).toMatchObject({ fetchCount: 0, cardKey: "AXIS:1234", autoFetchConsent: true });
    expect(db.cache.update.mock.calls[0][0].data).toMatchObject({ billAmount: 1234.5, minDue: 100, lastFetchedAt: now });
    expect(db.cache.update.mock.calls[0][0].data.nextFetchAt).toBeInstanceOf(Date);
    expect(db.log.create.mock.calls[0][0].data.outcome).toBe("SETU_CALL");
    expect(r.http).toBe(200);
  });
});

describe("minus logic", () => {
  it("max(0)", () => {
    expect(minusPayment({ billAmount: 5000, minDue: 500 }, 600)).toEqual({ billAmount: 4400, minDue: 0 });
    expect(minusPayment({ billAmount: 100, minDue: 50 }, 600)).toEqual({ billAmount: 0, minDue: 0 });
  });
  it("applies once per txn, keeps the cycle schedule, updates streak", async () => {
    let state: any = row({ fetchCount: 3, nextFetchAt: new Date(now.getTime() + D), lastStreakMonth: "2026-11", streakCount: 1 });
    db.cache.findMany.mockResolvedValue([state]);
    db.cache.findUnique.mockImplementation(async () => state);
    db.cache.update.mockImplementation(async ({ data }: any) => { state = { ...state, ...data }; return state; });
    const p = { userId: "u", txnId: "t1", billerId: "AXIS", category: "Credit Card", amountPaid: 600, paidAt: now };
    expect((await applyCardPaymentToCache(p)).applied).toBe(true);
    expect(state).toMatchObject({ billAmount: 4400, minDue: 0, streakCount: 2, lastStreakMonth: "2026-12" });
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
