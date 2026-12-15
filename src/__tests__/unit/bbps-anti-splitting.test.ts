import { describe, expect, it } from "vitest";
import {
  decideBbpsReward,
  istMonthWindow,
  MICRO_REWARDED_LIMIT,
  TIER1_POINTS,
} from "../../services/billpayRewards.service";
import { calcPayRewards } from "../../rewards/rewardCalc";
import { DEFAULT_REWARD_CONFIG } from "../../rewards/rewardConfig.schema";

const decide = (amount: number, priorSameBillCount: number, priorMicroRewardedCount = 0, isUtility = false) =>
  decideBbpsReward({ amount, isUtility, priorSameBillCount, priorMicroRewardedCount, canonicalKey: "K" });

describe("Cikka Pay anti-splitting", () => {
  it("1st payment on a bill/card earns the full slab", () => {
    const d = decide(30000, 0);
    expect(d.tier).toBe("FULL");
    expect(d.seq).toBe(1);
    // Table A ₹25,000.01–₹50,000: ₹19–22 cashback, 240–310 pts
    expect(d.cashbackPaise).toBeGreaterThanOrEqual(1900);
    expect(d.cashbackPaise).toBeLessThanOrEqual(2200);
    expect(d.points).toBeGreaterThanOrEqual(240);
    expect(d.points).toBeLessThanOrEqual(310);
  });

  it("2nd and 3rd payments get Tier-1 (₹0 + 15 pts) whatever the amount", () => {
    for (const prior of [1, 2]) {
      const d = decide(12000, prior);
      expect(d).toMatchObject({ tier: "TIER1", points: TIER1_POINTS, cashbackPaise: 0, seq: prior + 1 });
    }
  });

  it("4th+ payment gets nothing", () => {
    for (const prior of [3, 4, 10]) {
      expect(decide(8000, prior)).toMatchObject({ tier: "NONE", points: 0, cashbackPaise: 0 });
    }
  });

  it("splitting ₹30K into 8K + 12K + 5K gives one full reward and two Tier-1", () => {
    const tiers = [8000, 12000, 5000].map((amt, i) => decide(amt, i).tier);
    expect(tiers).toEqual(["FULL", "TIER1", "TIER1"]);
  });

  it("micro-payments (≤ ₹50): only 2 rewarded in total", () => {
    expect(decide(50, 0, 0).tier).toBe("FULL");
    expect(decide(20, 0, 1, true).tier).toBe("FULL");
    expect(decide(50, 0, MICRO_REWARDED_LIMIT).tier).toBe("MICRO_CAP");
    expect(decide(10, 0, MICRO_REWARDED_LIMIT, true)).toMatchObject({ tier: "MICRO_CAP", points: 0, cashbackPaise: 0 });
    // ₹50.01 is not a micro-payment
    expect(decide(50.01, 0, MICRO_REWARDED_LIMIT).tier).toBe("FULL");
  });

  it("cycle is the IST calendar month", () => {
    // 31 Dec 2026 23:30 IST = 18:00 UTC → December window
    const w = istMonthWindow(new Date("2026-12-31T18:00:00Z"));
    expect(w.start.toISOString()).toBe("2026-11-30T18:30:00.000Z");
    expect(w.end.toISOString()).toBe("2026-12-31T18:30:00.000Z");
    // 1 Jan 2027 00:30 IST → January window
    const j = istMonthWindow(new Date("2026-12-31T19:00:00Z"));
    expect(j.start.toISOString()).toBe("2026-12-31T18:30:00.000Z");
  });
});

describe("Cikka Pay tables", () => {
  const cc = (amt: number) => calcPayRewards(DEFAULT_REWARD_CONFIG, amt, "credit_card");
  const ut = (amt: number) => calcPayRewards(DEFAULT_REWARD_CONFIG, amt, "utility");

  it("Table A endpoints", () => {
    expect(cc(5)).toMatchObject({ cashbackEarned: 0, ciPointsEarned: 15 });
    const top = cc(150000);
    expect(top.cashbackEarned).toBeGreaterThanOrEqual(33);
    expect(top.cashbackEarned).toBeLessThanOrEqual(34);
    expect(top.ciPointsEarned).toBeGreaterThanOrEqual(360);
    expect(top.ciPointsEarned).toBeLessThanOrEqual(410);
  });

  it("Table B (utility) is separate from Table A", () => {
    expect(ut(40)).toMatchObject({ cashbackEarned: 0, ciPointsEarned: 15 });
    const u = ut(150);
    expect(u.cashbackEarned).toBeGreaterThanOrEqual(1);
    expect(u.cashbackEarned).toBeLessThanOrEqual(3);
    expect(u.ciPointsEarned).toBeGreaterThanOrEqual(15);
    expect(u.ciPointsEarned).toBeLessThanOrEqual(20);
    const top = ut(20000);
    expect(top.cashbackEarned).toBe(15);
    expect(top.ciPointsEarned).toBeGreaterThanOrEqual(150);
    expect(top.ciPointsEarned).toBeLessThanOrEqual(220);
    // Same amount, different table
    expect(ut(20000).cashbackEarned).not.toBe(cc(20000).cashbackEarned);
  });
});
