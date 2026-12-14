/**
 * Pure reward / fee calculations driven by a RewardConfig.
 * No I/O here — everything is deterministic so the dashboard simulator,
 * the backend credit path and tests all produce identical numbers.
 */
import type { CashbackSlab, RewardConfig } from "./rewardConfig.schema";

/** Round to paise. */
export const q = (x: number) => Math.round((Number(x) + Number.EPSILON) * 100) / 100;

/** Slab = last slab whose `min` ≤ amount (slabs are validated sorted & contiguous). */
export function findSlab(slabs: CashbackSlab[], amount: number): CashbackSlab {
  let found = slabs[0];
  for (const s of slabs) if (amount >= s.min) found = s;
  return found;
}

/**
 * Linear value inside a slab: `lo` at the slab's start, `hi` at its end, rounded to a whole number.
 * The open-ended last slab scales from its start up to 2× its start, then stays at `hi`.
 * Keep identical in Founder note/src/rewards/calc.ts and cikka-app/src/constants/cikkaPayRewards.ts.
 */
export function scaleInSlab(slab: CashbackSlab, amount: number, lo: number, hi: number): number {
  if (hi <= lo) return Math.round(lo);
  const end = slab.max ?? slab.min * 2;
  const span = end - slab.min;
  const frac = span > 0 ? Math.min(1, Math.max(0, (amount - slab.min) / span)) : 0;
  return Math.round(lo + frac * (hi - lo));
}

// ─── Cikka Mall ────────────────────────────────────────────────────────────────

export interface MallRewardsResult {
  orderAmount: number;
  cashbackEarned: number;
  cashbackRange: [number, number];
  isSpecialSeller: boolean;
  cashbackMultiplier: number;
  ciPointsEarned: number;
  rewardRatePercent: number;
  rewardRupees: number;
  /** ₹ value to the user: cashback + points converted at 6 pts = ₹1. */
  effectiveSavings: number;
  rewardsDisabled: boolean;
}

export function calcMallRewards(
  cfg: RewardConfig,
  orderAmount: number,
  isSpecialSeller = false,
  rewardRateOverridePercent?: number
): MallRewardsResult {
  const total = Math.max(0, Number(orderAmount) || 0);
  const multiplier = isSpecialSeller ? cfg.mall.specialSellerCashbackMultiplier : 1;
  const disabled = !cfg.mall.enabled || cfg.global.killSwitch.mall;

  if (total <= 0 || disabled) {
    return {
      orderAmount: total,
      cashbackEarned: 0,
      cashbackRange: [0, 0],
      isSpecialSeller,
      cashbackMultiplier: multiplier,
      ciPointsEarned: 0,
      rewardRatePercent: 0,
      rewardRupees: 0,
      effectiveSavings: 0,
      rewardsDisabled: disabled,
    };
  }

  const slab = findSlab(cfg.mall.cashbackSlabs, total);
  const cashbackEarned = q(slab.cashbackDefault * multiplier);

  const rewardRatePercent =
    rewardRateOverridePercent !== undefined && rewardRateOverridePercent >= 0
      ? Number(rewardRateOverridePercent)
      : isSpecialSeller
      ? cfg.mall.rewardRatePercent.special
      : cfg.mall.rewardRatePercent.normal;
  const rewardRupees = q(total * (rewardRatePercent / 100));
  const ciPointsEarned = Math.floor(rewardRupees * cfg.global.ciPointsPerRupee);

  return {
    orderAmount: total,
    cashbackEarned,
    cashbackRange: [q(slab.cashbackMin * multiplier), q(slab.cashbackMax * multiplier)],
    isSpecialSeller,
    cashbackMultiplier: multiplier,
    ciPointsEarned,
    rewardRatePercent,
    rewardRupees,
    effectiveSavings: q(cashbackEarned + ciPointsEarned / cfg.global.ciPointsPerRupee),
    rewardsDisabled: false,
  };
}

// ─── Cikka Pay ─────────────────────────────────────────────────────────────────

export type PayCategory = "credit_card" | "utility";

export interface PayRewardsResult {
  billAmount: number;
  cashbackEarned: number;
  cashbackRange: [number, number];
  ciPointsEarned: number;
  tier: "STANDARD" | "PREMIUM" | "VIP";
  rewardsDisabled: boolean;
}

export function calcPayRewards(cfg: RewardConfig, billAmount: number, category: PayCategory): PayRewardsResult {
  const total = Math.max(0, Number(billAmount) || 0);
  const ch = category === "utility" ? cfg.pay.utility : cfg.pay.creditCard;
  const disabled = !ch.enabled || cfg.global.killSwitch.pay;

  if (total <= 0 || disabled || total < ch.minAmount) {
    return { billAmount: total, cashbackEarned: 0, cashbackRange: [0, 0], ciPointsEarned: 0, tier: "STANDARD", rewardsDisabled: disabled };
  }

  const slab = findSlab(ch.slabs, total);
  const tier =
    total >= cfg.pay.tierThresholds.vip ? "VIP" : total >= cfg.pay.tierThresholds.premium ? "PREMIUM" : "STANDARD";

  if (ch.slabMode === "scale" && slab.ciPointsMin !== undefined && slab.ciPointsMax !== undefined) {
    return {
      billAmount: total,
      cashbackEarned: scaleInSlab(slab, total, slab.cashbackMin, slab.cashbackMax),
      cashbackRange: [slab.cashbackMin, slab.cashbackMax],
      ciPointsEarned: scaleInSlab(slab, total, slab.ciPointsMin, slab.ciPointsMax),
      tier,
      rewardsDisabled: false,
    };
  }

  return {
    billAmount: total,
    cashbackEarned: slab.cashbackDefault,
    cashbackRange: [slab.cashbackMin, slab.cashbackMax],
    ciPointsEarned: Math.round(total * ch.ciPointsPerRupeePaid),
    tier,
    rewardsDisabled: false,
  };
}

// ─── Seller payout & Cikka margin (ported 1:1 from the Founder Note HTML simulator) ──

export interface MallEconomicsInput {
  gsvPerUnit: number;
  quantity: number;
  commissionPercentOfNetBase?: number;
  rewardRatePercent?: number;
  shippingPerItem?: number;
  isSpecialSeller?: boolean;
}

export function calcMallEconomics(cfg: RewardConfig, input: MallEconomicsInput) {
  const m = cfg.mall;
  const g = cfg.global;
  const qty = Math.max(1, Math.floor(input.quantity || 1));
  const commRate =
    (input.commissionPercentOfNetBase ??
      (input.isSpecialSeller ? m.specialCommissionPercentOfNetBase : m.defaultCommissionPercentOfNetBase)) / 100;
  const rewardRate =
    (input.rewardRatePercent ?? (input.isSpecialSeller ? m.rewardRatePercent.special : m.rewardRatePercent.normal)) / 100;
  const shipUnit = input.shippingPerItem ?? m.shippingPerItemDefault;
  const svcGst = g.servicesGstPercent / 100;

  const totalGsv = q(input.gsvPerUnit * qty);
  const netBase = q(totalGsv / (1 + g.productGstPercent / 100));

  const part = (base: number) => {
    const b = q(base);
    const gst = q(b * svcGst);
    return { base: b, gst, total: q(b + gst) };
  };
  const commission = part(netBase * commRate);
  const shipping = part(shipUnit * qty);
  const success = part(totalGsv * (m.successChargePercentOfGsv / 100));
  const platform = part(m.sellerPlatformFeePerItem * qty);
  const tds = q(totalGsv * (m.tdsPercentOfGross / 100));
  const tcs = q(netBase * (m.tcsPercentOfNetBase / 100));
  const taxTotal = q(tds + tcs);

  const totalDeductions = q(commission.total + shipping.total + success.total + platform.total + taxTotal);
  const netSellerPayout = q(totalGsv - totalDeductions);

  // Buyer side
  const buyerFeeGst = q(m.buyerPlatformFee * svcGst);
  const buyerTotalPaid = q(totalGsv + m.buyerPlatformFee + buyerFeeGst);

  // Rewards liability
  const rewardRupees = q(totalGsv * rewardRate);
  const pointsEarned = Math.floor(rewardRupees * g.ciPointsPerRupee);

  // Cikka ledger (gateway assumed 2% + GST of buyer payment, offset by success charge)
  const gwFee = q(buyerTotalPaid * 0.02);
  const gwGst = q(gwFee * svcGst);
  const gstCollected = q(commission.gst + success.gst + platform.gst + shipping.gst + buyerFeeGst);
  const itcClaimed = q(shipping.gst + gwGst);
  const netGstGovt = q(gstCollected - itcClaimed);
  const cashOut = q(netSellerPayout + tds + tcs + gwFee + gwGst + shipping.total + netGstGovt);
  const cikkaRetained = q(buyerTotalPaid - cashOut);
  const cikkaMarginAfterPoints = q(cikkaRetained - rewardRupees);

  return {
    totalGsv,
    netBase,
    commission,
    shipping,
    success,
    platform,
    tax: { tds, tcs, total: taxTotal },
    totalDeductions,
    netSellerPayout,
    buyer: { platformFee: m.buyerPlatformFee, platformFeeGst: buyerFeeGst, totalPaid: buyerTotalPaid },
    rewards: { rewardRupees, pointsEarned },
    cikka: { cashOut, retained: cikkaRetained, marginAfterPoints: cikkaMarginAfterPoints, netGstGovt },
  };
}
