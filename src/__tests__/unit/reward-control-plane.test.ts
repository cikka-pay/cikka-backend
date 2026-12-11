import { describe, expect, it } from "vitest";
import {
  DEFAULT_REWARD_CONFIG,
  validateRewardConfig,
} from "../../rewards/rewardConfig.schema";
import { calcMallEconomics, calcMallRewards, calcPayRewards } from "../../rewards/rewardCalc";

// ── Frozen copy of the pre-control-plane hard-coded logic (reference for parity) ──
function legacyMall(total: number, special: boolean) {
  let base = 2;
  if (total <= 100) base = 2;
  else if (total <= 500) base = 7;
  else if (total <= 2000) base = 12;
  else if (total <= 5000) base = 21;
  else base = 30;
  const m = special ? 2 : 1;
  const rewardRupees = Math.round((total * ((special ? 25 : 8.5) / 100) + Number.EPSILON) * 100) / 100;
  return { cashback: base * m, points: Math.floor(rewardRupees * 6) };
}
function legacyPay(total: number) {
  let cb = 2;
  if (total < 100) cb = 2;
  else if (total <= 500) cb = 5;
  else if (total <= 3500) cb = 10;
  else if (total <= 10000) cb = 15;
  else if (total <= 50000) cb = 17;
  else if (total <= 100000) cb = 19;
  else cb = 22;
  const tier = total >= 50000 ? "VIP" : total >= 20000 ? "PREMIUM" : "STANDARD";
  return { cashback: cb, points: Math.round(total * 0.1), tier };
}

const amounts: number[] = [];
for (let a = 1; a <= 6000; a += 1) amounts.push(a);
for (let a = 6000; a <= 200000; a += 97) amounts.push(a);
amounts.push(99.99, 100, 100.01, 100.5, 500, 500.01, 500.5, 2000, 2000.01, 3500, 3500.01, 5000, 5000.01,
  10000, 10000.01, 50000, 50000.01, 100000, 100000.01);

describe("reward config v1 parity with legacy hard-coded logic", () => {
  it("default config is valid", () => {
    const v = validateRewardConfig(DEFAULT_REWARD_CONFIG);
    expect(v.ok ? [] : v.errors).toEqual([]);
  });

  it("mall cashback & points identical for every amount (normal + special)", () => {
    for (const a of amounts) {
      for (const special of [false, true]) {
        const r = calcMallRewards(DEFAULT_REWARD_CONFIG, a, special);
        const l = legacyMall(a, special);
        expect([a, special, r.cashbackEarned, r.ciPointsEarned]).toEqual([a, special, l.cashback, l.points]);
      }
    }
  });

  it("pay cashback, points & tier identical for every amount", () => {
    for (const a of amounts) {
      for (const cat of ["credit_card", "utility"] as const) {
        const r = calcPayRewards(DEFAULT_REWARD_CONFIG, a, cat);
        const l = legacyPay(a);
        expect([a, r.cashbackEarned, r.ciPointsEarned, r.tier]).toEqual([a, l.cashback, l.points, l.tier]);
      }
    }
  });
});

describe("seller payout economics match the Founder Note HTML simulator", () => {
  it("Normal ₹4,000 @ 22% / 8.5%", () => {
    const e = calcMallEconomics(DEFAULT_REWARD_CONFIG, { gsvPerUnit: 4000, quantity: 1, commissionPercentOfNetBase: 22, rewardRatePercent: 8.5 });
    expect(e.netBase).toBe(3389.83);
    expect(e.commission).toEqual({ base: 745.76, gst: 134.24, total: 880 });
    expect(e.shipping.total).toBe(64.9);
    expect(e.success.total).toBe(94.4);
    expect(e.platform.total).toBe(17.7);
    expect(e.tax).toEqual({ tds: 4, tcs: 16.95, total: 20.95 });
    expect(e.netSellerPayout).toBe(2922.05);
    expect(e.buyer.totalPaid).toBe(4011.79);
    expect(e.rewards).toEqual({ rewardRupees: 340, pointsEarned: 2040 });
    expect(e.cikka.retained).toBe(770.51);
    expect(e.cikka.marginAfterPoints).toBe(430.51);
  });

  it("special sellers use the special commission by default", () => {
    const e = calcMallEconomics(DEFAULT_REWARD_CONFIG, { gsvPerUnit: 6000, quantity: 1, isSpecialSeller: true });
    expect(e.commission.base).toBe(Math.round(5084.75 * 0.42 * 100) / 100);
    expect(e.rewards.rewardRupees).toBe(1500);
  });
});

describe("validator", () => {
  const clone = () => JSON.parse(JSON.stringify(DEFAULT_REWARD_CONFIG));
  it("rejects changing the 6 points = ₹1 invariant", () => {
    const c = clone(); c.global.ciPointsPerRupee = 4;
    expect(validateRewardConfig(c).ok).toBe(false);
  });
  it("rejects overlapping and gapped slabs", () => {
    const c = clone(); c.mall.cashbackSlabs[1].min = 50;
    expect(validateRewardConfig(c).ok).toBe(false);
    const d = clone(); d.mall.cashbackSlabs[1].min = 300;
    expect(validateRewardConfig(d).ok).toBe(false);
  });
  it("rejects default outside its range and an open-ended middle slab", () => {
    const c = clone(); c.mall.cashbackSlabs[0].cashbackDefault = 9;
    expect(validateRewardConfig(c).ok).toBe(false);
    const d = clone(); d.pay.utility.slabs[2].max = null;
    expect(validateRewardConfig(d).ok).toBe(false);
  });
  it("kill switch zeroes rewards", () => {
    const c = clone(); c.global.killSwitch.mall = true; c.global.killSwitch.pay = true;
    expect(calcMallRewards(c, 4000).cashbackEarned).toBe(0);
    expect(calcPayRewards(c, 4000, "utility").ciPointsEarned).toBe(0);
  });
});
