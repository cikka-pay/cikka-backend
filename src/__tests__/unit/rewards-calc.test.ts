import { describe, it, expect } from "vitest";
import { RewardsCalcService } from "../../services/rewardsCalc.service";

describe("RewardsCalcService - Unified Calculation Engine", () => {
  describe("1. Cikka Pay Bill Payment Cashback Tiers (11-Slab Matrix)", () => {
    it("First slab (₹1 - ₹10): offers ₹0 cashback and 15 CI Points", () => {
      const res10 = RewardsCalcService.calculateBillPaymentRewards(10);
      expect(res10.cashbackEarned).toBe(0);
      expect(res10.cashbackRange).toEqual([0, 0]);
      expect(res10.ciPointsEarned).toBe(15);
      expect(res10.tier).toBe("STANDARD");
    });

    it("Slab S2-S4 (₹11 - ₹1,000): scales across STANDARD cashback and CI Point slabs", () => {
      const res50 = RewardsCalcService.calculateBillPaymentRewards(50);
      expect(res50.cashbackRange).toEqual([2, 5]);
      expect(res50.cashbackEarned).toBe(5);
      expect(res50.ciPointsEarned).toBe(15);

      const res100 = RewardsCalcService.calculateBillPaymentRewards(100);
      expect(res100.cashbackRange).toEqual([5, 6]);
      expect(res100.cashbackEarned).toBe(6);
      expect(res100.ciPointsEarned).toBe(20);

      const res500 = RewardsCalcService.calculateBillPaymentRewards(500);
      expect(res500.cashbackRange).toEqual([6, 8]);
      expect(res500.cashbackEarned).toBeGreaterThanOrEqual(6);
      expect(res500.cashbackEarned).toBeLessThanOrEqual(8);
      expect(res500.ciPointsEarned).toBeGreaterThanOrEqual(45);
      expect(res500.ciPointsEarned).toBeLessThanOrEqual(55);
    });

    it("Slab S5 (₹1,001 - ₹5,000): supports ₹4,300 benchmark and deterministic seeded PRNG", () => {
      const res4300 = RewardsCalcService.calculateBillPaymentRewards(4300);
      // Pay rewards scale linearly inside a slab, so assert the slab bounds rather than a pinned point.
      expect(res4300.cashbackRange).toEqual([10, 11]);
      expect(res4300.cashbackEarned).toBeGreaterThanOrEqual(10);
      expect(res4300.cashbackEarned).toBeLessThanOrEqual(11);
      expect(res4300.ciPointsEarned).toBeGreaterThanOrEqual(60);
      expect(res4300.ciPointsEarned).toBeLessThanOrEqual(75);

      const seededA = RewardsCalcService.calculateCikkaPayRewards("pay_test_123", 1500, false);
      const seededB = RewardsCalcService.calculateCikkaPayRewards("pay_test_123", 1500, false);
      expect(seededA).toEqual(seededB);
      expect(seededA.cashbackEarned).toBeGreaterThanOrEqual(10);
      expect(seededA.cashbackEarned).toBeLessThanOrEqual(11);
    });

    it("Slab S6-S7 (₹5,001 - ₹25,000): PREMIUM tier", () => {
      const res5000 = RewardsCalcService.calculateBillPaymentRewards(5000);
      expect(res5000.cashbackEarned).toBe(11);

      const res25000 = RewardsCalcService.calculateBillPaymentRewards(25000);
      expect(res25000.cashbackRange).toEqual([16, 18]);
      expect(res25000.cashbackEarned).toBe(18);
      expect(res25000.ciPointsEarned).toBe(240);
      expect(res25000.tier).toBe("PREMIUM");
    });

    it("Slab S8-S11 (₹25,001 - >₹1,00,000): VIP tier", () => {
      const res75000 = RewardsCalcService.calculateBillPaymentRewards(75000);
      expect(res75000.cashbackRange).toEqual([23, 30]);
      expect(res75000.cashbackEarned).toBe(30);
      expect(res75000.ciPointsEarned).toBe(330);
      expect(res75000.tier).toBe("VIP");

      const res150000 = RewardsCalcService.calculateBillPaymentRewards(150000);
      expect(res150000.cashbackRange).toEqual([33, 34]);
      expect(res150000.cashbackEarned).toBeGreaterThanOrEqual(33);
      expect(res150000.cashbackEarned).toBeLessThanOrEqual(34);
      expect(res150000.ciPointsEarned).toBeGreaterThanOrEqual(360);
      expect(res150000.ciPointsEarned).toBeLessThanOrEqual(410);
      // Tiers are STANDARD / PREMIUM / VIP (no ELITE tier in the live reward config)
      expect(res150000.tier).toBe("VIP");
    });
  });

  describe("2. Cikka Mall Cashback Tiers & Special Sellers Multiplier", () => {
    it("≤ ₹100 product offers ₹1-₹2 (default ₹2), doubled to ₹4 for special seller", () => {
      const standard = RewardsCalcService.calculateMallPurchaseRewards(80, false);
      expect(standard.cashbackEarned).toBe(2);
      expect(standard.cashbackRange).toEqual([1, 2]);

      const special = RewardsCalcService.calculateMallPurchaseRewards(80, true);
      expect(special.cashbackEarned).toBe(4);
      expect(special.cashbackRange).toEqual([2, 4]);
      expect(special.isSpecialSeller).toBe(true);
    });

    it("₹100 to ₹500 product offers ₹6-₹8 (default ₹7), doubled to ₹14 for special seller", () => {
      const standard = RewardsCalcService.calculateMallPurchaseRewards(350, false);
      expect(standard.cashbackEarned).toBe(7);
      expect(standard.cashbackRange).toEqual([6, 8]);

      const special = RewardsCalcService.calculateMallPurchaseRewards(350, true);
      expect(special.cashbackEarned).toBe(14);
      expect(special.cashbackRange).toEqual([12, 16]);
    });

    it("₹500 to ₹2,000 product offers ₹10-₹15 (default ₹12), doubled to ₹24 for special seller", () => {
      const standard = RewardsCalcService.calculateMallPurchaseRewards(1200, false);
      expect(standard.cashbackEarned).toBe(12);
      expect(standard.cashbackRange).toEqual([10, 15]);

      const special = RewardsCalcService.calculateMallPurchaseRewards(1200, true);
      expect(special.cashbackEarned).toBe(24);
      expect(special.cashbackRange).toEqual([20, 30]);
    });

    it("₹2,000 to ₹5,000 product offers ₹17-₹25 (default ₹21), doubled to ₹42 for special seller", () => {
      const standard = RewardsCalcService.calculateMallPurchaseRewards(4000, false);
      expect(standard.cashbackEarned).toBe(21);
      expect(standard.cashbackRange).toEqual([17, 25]);

      const special = RewardsCalcService.calculateMallPurchaseRewards(4000, true);
      expect(special.cashbackEarned).toBe(42);
      expect(special.cashbackRange).toEqual([34, 50]);
    });

    it("₹5,000 to ₹15,000+ product offers ₹30 flat, doubled to ₹60 for special seller", () => {
      const standard = RewardsCalcService.calculateMallPurchaseRewards(8500, false);
      expect(standard.cashbackEarned).toBe(30);
      expect(standard.cashbackRange).toEqual([30, 30]);

      const special = RewardsCalcService.calculateMallPurchaseRewards(8500, true);
      expect(special.cashbackEarned).toBe(60);
      expect(special.cashbackRange).toEqual([60, 60]);
    });
  });

  describe("3. Reward Store Redemption Billing & Zero Rewards Rule", () => {
    it("charges the ₹11.79 platform fee with 0 cashback and 0 points earned", () => {
      const standard = RewardsCalcService.calculateRewardsStoreRedemption(2500, 2500);
      expect(standard.productValue).toBe(2500);
      expect(standard.pointsBurned).toBe(2500);
      expect(standard.cashbackEarned).toBe(0);
      expect(standard.ciPointsEarned).toBe(0);
      expect(standard.customerPlatformFee).toBe(9.99);
      expect(standard.customerPlatformFeeGst).toBe(1.80);
      expect(standard.totalPayableByCustomer).toBe(11.79);
    });

    it("exact custom points required are deducted", () => {
      const custom = RewardsCalcService.calculateRewardsStoreRedemption(1500, 1850);
      expect(custom.pointsBurned).toBe(1850);
      expect(custom.totalPayableByCustomer).toBe(11.79);
    });
  });

  describe("4. Coupons & Brand Vouchers Valuation (6 CI Points = ₹1)", () => {
    it("enforces immutable 6 CI Points = ₹1 ratio for voucher redemptions and effective savings", () => {
      expect(RewardsCalcService.CI_POINTS_PER_RUPEE).toBe(6);
      expect(RewardsCalcService.COUPON_CI_POINTS_PER_RUPEE).toBe(6);

      const coupon100 = RewardsCalcService.calculateCouponTransaction({
        mode: "REDEMPTION",
        denomination: 100,
      });
      expect(coupon100.pointsBurned).toBe(600);
      expect(coupon100.cashbackEarned).toBe(0);
      expect(coupon100.ciPointsEarned).toBe(0);

      const coupon500 = RewardsCalcService.calculateCouponTransaction({
        mode: "REDEMPTION",
        denomination: 500,
      });
      expect(coupon500.pointsBurned).toBe(3000);

      const coupon1000 = RewardsCalcService.calculateCouponTransaction({
        mode: "REDEMPTION",
        denomination: 1000,
      });
      expect(coupon1000.pointsBurned).toBe(6000);

      // Verify Mall effectiveSavings converts earned CI Points (8.5% of GSV @ 6 pts/₹1) to INR
      const mall1k = RewardsCalcService.calculateMallPurchaseRewards(1000, false);
      expect(mall1k.ciPointsEarned).toBe(510);
      expect(mall1k.effectiveSavings).toBe(mall1k.cashbackEarned + 85);

      const mall25k = RewardsCalcService.calculateMallPurchaseRewards(25000, false);
      expect(mall25k.ciPointsEarned).toBe(12750);
      expect(mall25k.effectiveSavings).toBe(mall25k.cashbackEarned + Math.round(12750 / 6));
    });
  });

  describe("5. Dual Calculator Mathematical Engine (CIKKA_FINANCIAL_LOGIC_SPEC Section 5)", () => {
    it("Mode 1: Target Product Value (V) -> Required CI Points (P) = ceil(quantize(6 * (1 - c) * V))", () => {
      // Coupon (c = 0): 6 CI Points = ₹1
      expect(RewardsCalcService.calculateCouponPointsRequired(1000)).toBe(6000);

      // Normal Seller (c = 0.22): saves 22% points
      expect(RewardsCalcService.calculateSellerProductPointsRequired(1000, false)).toBe(4680);

      // Special Seller (c = 0.42): saves 42% points
      expect(RewardsCalcService.calculateSellerProductPointsRequired(1000, true)).toBe(3480);
    });

    it("Mode 2: Available CI Points Balance (P) -> Max Unlocked Product Value (V) in INR", () => {
      const p = 2040;

      // Normal Seller (c = 0.22): 2040 / (6 * 0.78) = ₹435.89 (+28% boost)
      const normal = RewardsCalcService.calculateMallRedemptionPower(p, 22);
      expect(normal.mallMaxProductValue).toBe(435.89);
      expect(normal.boostPct).toBe(28);

      // Special Seller (c = 0.42): 2040 / (6 * 0.58) = ₹586.20 (+72% boost)
      const special = RewardsCalcService.calculateMallRedemptionPower(p, 42);
      expect(special.mallMaxProductValue).toBe(586.2);
      expect(special.boostPct).toBe(72);
    });
  });

  describe("6. BBPS Utility Bill Payment Slabs (Section 6.2 Table)", () => {
    it("differentiates utility bill payment slabs from credit card slabs", () => {
      // ₹100 Utility Bill falls in the ₹51 - ₹200 utility slab
      const util100 = RewardsCalcService.calculateBillPaymentRewards(100, "utility");
      expect(util100.cashbackEarned).toBeGreaterThanOrEqual(1);
      expect(util100.cashbackEarned).toBeLessThanOrEqual(3);
      expect(util100.ciPointsEarned).toBeGreaterThanOrEqual(15);
      expect(util100.ciPointsEarned).toBeLessThanOrEqual(20);

      // ₹15,000 Utility Bill falls in the > ₹12,000 utility slab
      const util15k = RewardsCalcService.calculateBillPaymentRewards(15000, "utility");
      expect(util15k.cashbackEarned).toBe(15);
      expect(util15k.ciPointsEarned).toBeGreaterThanOrEqual(150);
      expect(util15k.ciPointsEarned).toBeLessThanOrEqual(220);
    });
  });
});
