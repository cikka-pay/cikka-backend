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

  // Cikka Pay (credit card AND utility) intentionally moved to the official 11-slab table.
  it("utility bills use the official utility table (Table B), not the credit card table", () => {
    const bill = calcPayRewards(DEFAULT_REWARD_CONFIG, 8211, "utility");
    // Table B ₹4,000.01–₹9,000: ₹7–11 cashback, 75–90 CI Points
    expect(bill.cashbackEarned).toBeGreaterThanOrEqual(7);
    expect(bill.cashbackEarned).toBeLessThanOrEqual(11);
    expect(bill.ciPointsEarned).toBeGreaterThanOrEqual(75);
    expect(bill.ciPointsEarned).toBeLessThanOrEqual(90);
    expect(calcPayRewards(DEFAULT_REWARD_CONFIG, 8211, "credit_card").ciPointsEarned).not.toBe(bill.ciPointsEarned);
  });

});

describe("Cikka Pay credit card official table (scale mode)", () => {
  const cc = (a: number) => {
    const r = calcPayRewards(DEFAULT_REWARD_CONFIG, a, "credit_card");
    return [r.cashbackEarned, r.ciPointsEarned];
  };
  it("matches the table at every slab start and end", () => {
    const expected: Array<[number, number, number]> = [
      [1, 0, 15], [10, 0, 15],
      [11, 2, 15], [50, 5, 15],
      [51, 5, 20], [100, 6, 20],
      [101, 6, 45], [1000, 8, 55],
      [1001, 10, 60], [5000, 11, 75],
      [5001, 12, 100], [10000, 15, 180],
      [10001, 16, 180], [25000, 18, 240],
      [25001, 19, 240], [50000, 22, 310],
      [50001, 23, 310], [75000, 30, 330],
      [75001, 31, 330], [100000, 32, 360],
      [100001, 33, 360], [200000, 34, 410], [1000000, 34, 410],
    ];
    for (const [a, cb, pts] of expected) expect([a, ...cc(a)]).toEqual([a, cb, pts]);
  });
  it("scales with the amount inside a slab (₹5,667 → ₹12 + 111 points)", () => {
    expect(cc(5667)).toEqual([12, 111]);
  });
  it("paise amounts between slabs still get a slab", () => {
    expect(cc(10.5)).toEqual([2, 15]);
    expect(cc(100.5)).toEqual([6, 45]);
  });
  it("never decreases as the bill grows", () => {
    let prev = [0, 0];
    for (let a = 1; a <= 300000; a += a < 1000 ? 1 : 97) {
      const cur = cc(a);
      expect(cur[0]).toBeGreaterThanOrEqual(prev[0]);
      expect(cur[1]).toBeGreaterThanOrEqual(prev[1]);
      prev = cur;
    }
  });
  it("a scale-mode slab without a points range is rejected", () => {
    const bad = JSON.parse(JSON.stringify(DEFAULT_REWARD_CONFIG));
    delete bad.pay.creditCard.slabs[3].ciPointsMax;
    const v = validateRewardConfig(bad);
    expect(v.ok).toBe(false);
  });
  it("older configs without the new fields stay valid and keep the legacy rule", () => {
    const old = JSON.parse(JSON.stringify(DEFAULT_REWARD_CONFIG));
    // A pre-table channel: the original 7 Cikka Pay slabs, no slabMode, no points ranges.
    old.pay.creditCard = {
      enabled: true, minAmount: 1, ciPointsPerRupeePaid: 0.1,
      slabs: [
        { min: 0, max: 99.99, cashbackMin: 2, cashbackMax: 2, cashbackDefault: 2 },
        { min: 100, max: 500, cashbackMin: 4, cashbackMax: 6, cashbackDefault: 5 },
        { min: 500.01, max: 3500, cashbackMin: 10, cashbackMax: 11, cashbackDefault: 10 },
        { min: 3500.01, max: 10000, cashbackMin: 15, cashbackMax: 16, cashbackDefault: 15 },
        { min: 10000.01, max: 50000, cashbackMin: 17, cashbackMax: 18, cashbackDefault: 17 },
        { min: 50000.01, max: 100000, cashbackMin: 19, cashbackMax: 20, cashbackDefault: 19 },
        { min: 100000.01, max: null, cashbackMin: 22, cashbackMax: 22, cashbackDefault: 22 },
      ],
    };
    const v = validateRewardConfig(old);
    expect(v.ok).toBe(true);
    for (const amt of [5, 99, 500, 5667, 49611, 250000]) {
      const r = calcPayRewards(old, amt, "credit_card");
      const l = legacyPay(amt);
      expect([amt, r.cashbackEarned, r.ciPointsEarned]).toEqual([amt, l.cashback, l.points]);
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
