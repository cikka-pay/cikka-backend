/**
 * Cikka Platform — Unified Rewards, Cashback & CI Points Calculation Engine
 * 
 * CORE RULES:
 * 1. NO CASHBACK or CI Points are ever awarded on Rewards Store product redemptions/purchases.
 *    Rewards Store is strictly a points-burning channel.
 * 2. Rewards (both Cashback and CI Points) are EXCLUSIVELY offered for:
 *    a) Bill payment transactions through Cikka Pay (Credit Card & BBPS utility bills)
 *    b) Cikka Mall direct product purchases (E-Commerce checkouts paid with money)
 * 3. Products & Coupons Logic:
 *    - Cikka Mall Products: Earn direct cashback (1.5% - 3%) and CI Points (10x - 45x tiered).
 *    - Rewards Store Products: 100% points redemption burn (e.g. 1 CI Point = ₹1 face value).
 *    - Coupons / Brand Vouchers:
 *        • Redeemed via CI Points (Hubble): 1 CI Point = ₹1 face value. Zero cashback, Zero points earned.
 *        • Purchased via Cikka Pay: Brand discount (1% - 5%) + CI points earned on net payable.
 */

import { calcMallRewards, calcPayRewards, type PayCategory } from "../rewards/rewardCalc";
import { RewardsConfigService } from "./rewardsConfig.service";

export interface MallProductRewards {
  orderAmount: number;
  cashbackEarned: number;
  cashbackRange?: [number, number];
  isSpecialSeller?: boolean;
  cashbackMultiplier?: number;
  ciPointsEarned: number;
  effectiveSavings: number;
  status: "PENDING_DELIVERY_WINDOW";
}

export interface BillPaymentRewards {
  billAmount: number;
  cashbackEarned: number;
  cashbackRange?: [number, number];
  ciPointsEarned: number;
  tier: "STANDARD" | "PREMIUM" | "VIP";
}

export interface RewardsStoreRedemptionResult {
  productValue: number;
  pointsBurned: number;
  cashbackEarned: 0;
  ciPointsEarned: 0;
  customerPlatformFee: number;
  customerPlatformFeeGst: number;
  totalPayableByCustomer: number;
}

export interface CouponRewardResult {
  type: "REDEMPTION" | "PURCHASE";
  denomination: number;
  pointsBurned: number;
  cashbackEarned: number;
  ciPointsEarned: number;
  brandDiscount: number;
  netPayable: number;
}

export class RewardsCalcService {
  /** INVARIANT (AGENTS.md): 6 CI Points = ₹1. Never change. */
  static readonly CI_POINTS_PER_RUPEE = 6;
  static readonly COUPON_CI_POINTS_PER_RUPEE = 6;

  /** Seller commission used for C-Cart pricing: Special 42%, Normal 22%. */
  static readonly NORMAL_SELLER_COMMISSION = 0.22;
  static readonly SPECIAL_SELLER_COMMISSION = 0.42;

  /**
   * C-Cart: CI Points to redeem one unit of a Cikka Mall product worth `rupees`:
   * ceil(6 × (1 − commission) × value) → 4.68 pts/₹ (Normal), 3.48 pts/₹ (Special).
   * Same formula as the app (src/constants/rewards.ts calculateRewardProductPoints).
   */
  static calculateSellerProductPointsRequired(rupees: number, isSpecialSeller: boolean): number {
    const v = Math.max(0, Number(rupees) || 0);
    const c = isSpecialSeller ? RewardsCalcService.SPECIAL_SELLER_COMMISSION : RewardsCalcService.NORMAL_SELLER_COMMISSION;
    const raw = RewardsCalcService.CI_POINTS_PER_RUPEE * (1 - c) * v;
    return Math.ceil(Math.round(raw * 100) / 100);
  }

  /** CI Points needed to redeem an item/coupon worth `rupees` (₹100 → 600 pts). */
  static calculateCouponPointsRequired(rupees: number): number {
    const r = Math.max(0, Number(rupees) || 0);
    return Math.round(r * RewardsCalcService.COUPON_CI_POINTS_PER_RUPEE);
  }

  /**
   * 1. CIKKA MALL PRODUCT PURCHASE
   * New Tiered Cashback Rules:
   *   • ≤ ₹100: ₹1 - ₹2 (default: ₹2)
   *   • ₹100 - ₹500: ₹6 - ₹8 (default: ₹7)
   *   • ₹500 - ₹2,000: ₹10 - ₹15 (default: ₹12)
   *   • ₹2,000 - ₹5,000: ₹17 - ₹25 (default: ₹21)
   *   • ₹5,000 - ₹15,000: ₹30 flat
   *   • > ₹15,000: ₹30 flat
   *
   * Special Sellers Rule:
   *   If user purchases from a special seller, cashback numbers are DOUBLED (2x).
   */
  static calculateMallPurchaseRewards(
    orderAmount: number,
    isSpecialSeller: boolean = false,
    customRewardRatePercent?: number
  ): MallProductRewards & { rewardRatePercent?: number; rewardRupees?: number; configVersion?: number } {
    // Values come from the live reward config (Founder Note dashboard → reward_config_versions).
    const r = calcMallRewards(RewardsConfigService.current(), orderAmount, Boolean(isSpecialSeller), customRewardRatePercent);
    return {
      orderAmount: r.orderAmount,
      cashbackEarned: r.cashbackEarned,
      cashbackRange: r.cashbackRange,
      isSpecialSeller: r.isSpecialSeller,
      cashbackMultiplier: r.cashbackMultiplier,
      ciPointsEarned: r.ciPointsEarned,
      // INVARIANT: 6 CI Points = ₹1 (previously mis-valued at ₹0.25/pt)
      effectiveSavings: r.effectiveSavings,
      status: "PENDING_DELIVERY_WINDOW",
      rewardRatePercent: r.rewardRatePercent,
      rewardRupees: r.rewardRupees,
      configVersion: RewardsConfigService.currentMeta().version,
    };
  }

  /**
   * 2. CIKKA PAY BILL PAYMENT (Credit Card & BBPS Utility Bills)
   * New Tiered Cashback Rules:
   *   • < ₹100: ₹2 flat
   *   • ₹100 - ₹500: ₹4 - ₹6 (default: ₹5)
   *   • ₹500 - ₹3,500: ₹10 - ₹11 (default: ₹10)
   *   • ₹3,500 - ₹10,000: ₹15 - ₹16 (default: ₹15)
   *   • ₹10,000 - ₹50,000: ₹17 - ₹18 (default: ₹17)
   *   • ₹50,000 - ₹100,000: ₹19 - ₹20 (default: ₹19)
   *   • > ₹100,000: ₹22 flat
   *
   * CI Points: 1 CI Point per ₹10 of bill amount (10% rate).
   */
  static calculateCikkaPayRewards(
    _seedKey: string,
    billAmount: number,
    isUtility: boolean
  ): { ciPointsEarned: number; cashbackEarned: number; cashbackPaise: number; tier: string; slabId: string; hasCashback: boolean; configVersion: number } {
    const res = calcPayRewards(RewardsConfigService.current(), billAmount, isUtility ? "utility" : "credit_card");
    return {
      ciPointsEarned: res.ciPointsEarned,
      cashbackEarned: res.cashbackEarned,
      cashbackPaise: Math.round(res.cashbackEarned * 100),
      tier: res.tier,
      slabId: res.tier,
      hasCashback: res.cashbackEarned > 0,
      configVersion: RewardsConfigService.currentMeta().version,
    };
  }

  /** Bill payment rewards from the live config (credit-card slabs unless `category` = utility). */
  static calculateBillPaymentRewards(billAmount: number, category: PayCategory = "credit_card"): BillPaymentRewards {
    const r = calcPayRewards(RewardsConfigService.current(), billAmount, category);
    return {
      billAmount: r.billAmount,
      cashbackEarned: r.cashbackEarned,
      cashbackRange: r.cashbackRange,
      ciPointsEarned: r.ciPointsEarned,
      tier: r.tier,
    };
  }

  /**
   * 3. REWARDS STORE PRODUCT REDEMPTION
   * STRICT POLICY: ZERO CASHBACK and ZERO CI POINTS EARNED.
   * Product value is sponsored 100% by Cikka Corporate Treasury against burned CI Points.
   * Customer fee: Platform Fee (₹9.99 + 18% GST = ₹11.79), received directly by Cikka.
   */
  static calculateRewardsStoreRedemption(
    productValue: number,
    customPointsRequired?: number
  ): RewardsStoreRedemptionResult {
    const val = Math.max(0, Number(productValue) || 1000);
    // Standard conversion: 6 CI Points = ₹1 (AGENTS.md invariant) unless custom specified
    const pointsBurned =
      customPointsRequired !== undefined && customPointsRequired > 0
        ? Number(customPointsRequired)
        : RewardsCalcService.calculateCouponPointsRequired(val);

    const customerPlatformFee = 9.99;
    const customerPlatformFeeGst = 1.8;
    const platformFeeTotal = 11.79;
    const totalPayableByCustomer = platformFeeTotal;

    return {
      productValue: val,
      pointsBurned,
      cashbackEarned: 0, // Strict rule: No cashback on rewards store redemptions
      ciPointsEarned: 0, // Strict rule: No new points generated on rewards burn
      customerPlatformFee,
      customerPlatformFeeGst,
      totalPayableByCustomer,
    };
  }

  /**
   * 4. COUPONS & BRAND VOUCHERS (Hubble Integration)
   * Mode A: Points Redemption -> Member burns CI points (1 pt = ₹1 voucher). ZERO cashback, ZERO points.
   * Mode B: Cash/UPI Purchase -> Member gets Brand Discount (1%-5%) + earns CI points on net paid.
   */
  static calculateCouponTransaction(params: {
    mode: "REDEMPTION" | "PURCHASE";
    denomination: number;
    brandDiscountPercent?: number;
  }): CouponRewardResult {
    const denom = Math.max(0, Number(params.denomination) || 0);

    if (params.mode === "REDEMPTION") {
      // Free voucher via CI Points burn (6 CI Points = ₹1 Face Value): 0 cashback, 0 points earned
      return {
        type: "REDEMPTION",
        denomination: denom,
        pointsBurned: RewardsCalcService.calculateCouponPointsRequired(denom),
        cashbackEarned: 0,
        ciPointsEarned: 0,
        brandDiscount: 0,
        netPayable: 0,
      };
    } else {
      // Real-money voucher purchase via Cikka Pay: Brand discount + CI Points
      const discPercent = params.brandDiscountPercent || 0;
      const brandDiscount = Math.round((denom * discPercent) / 100);
      const netPayable = Math.max(0, denom - brandDiscount);
      // Earn 10% in CI Points on net money paid
      const ciPointsEarned = Math.round(netPayable * 0.1);

      return {
        type: "PURCHASE",
        denomination: denom,
        pointsBurned: 0,
        cashbackEarned: 0, // Instant discount already passed to user
        ciPointsEarned,
        brandDiscount,
        netPayable,
      };
    }
  }

  /**
   * Section 11 Option B: Cikka Mall Product Redemption Purchasing Power & Gain
   * Matches HTML simulator:
   *   mallMaxProductValue = FLOOR((points / (6 * (1 - c2))) * 100) / 100
   *   boostPct = ((1 / (1 - c2)) - 1) * 100
   *   mallCikkaGain = round2(24.99 + 0.0175 * mallMaxProductValue)
   */
  static calculateMallRedemptionPower(points: number, mallCommissionPercent: number = RewardsConfigService.current().mall.redemptionMallCommissionPercent) {
    const pts = Math.max(0, Math.floor(Number(points) || 0));
    const c2 = Math.min(0.99, Math.max(0, Number(mallCommissionPercent) / 100));
    const mallMaxProductValue = Math.floor((pts / (this.CI_POINTS_PER_RUPEE * (1 - c2))) * 100) / 100;
    const boostPct = Math.round(((1 / (1 - c2)) - 1) * 100);
    const mallCikkaGain = Math.round((24.99 + 0.0175 * mallMaxProductValue + Number.EPSILON) * 100) / 100;

    return {
      points: pts,
      mallCommissionPercent,
      mallMaxProductValue,
      boostPct,
      mallCikkaGain,
    };
  }
}
