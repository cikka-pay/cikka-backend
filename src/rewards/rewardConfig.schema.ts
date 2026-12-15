/**
 * Reward Control Plane — config document schema.
 *
 * One RewardConfig document drives every Cikka Mall and Cikka Pay reward/fee number.
 * It is edited in the Founder Note dashboard, stored versioned in Postgres
 * (reward_config_versions) and read by RewardsCalcService at runtime.
 *
 * INVARIANT (AGENTS.md): 6 CI Points = ₹1. The validator rejects any other value.
 */
import { z } from "zod";

export const CI_POINTS_PER_RUPEE_INVARIANT = 6;

const money = z.number().min(0).max(10_000_000);
const pct = (max: number) => z.number().min(0).max(max);

export const cashbackSlabSchema = z.object({
  /** Inclusive lower bound (₹). */
  min: money,
  /** Inclusive upper bound (₹); null = no upper cap (must be the last slab). */
  max: money.nullable(),
  cashbackMin: money,
  cashbackMax: money,
  /** Amount actually credited (fixed, deterministic). */
  cashbackDefault: money,
  label: z.string().max(80).optional(),
  /**
   * Optional CI Points range for this slab (Cikka Pay "scale" mode). When the channel's
   * slabMode is "scale", points scale linearly from ciPointsMin at the slab's start to
   * ciPointsMax at its end. Absent on older configs (they keep the per-rupee rate).
   */
  ciPointsMin: z.number().int().min(0).max(1_000_000).optional(),
  ciPointsMax: z.number().int().min(0).max(1_000_000).optional(),
});
export type CashbackSlab = z.infer<typeof cashbackSlabSchema>;

const payChannelSchema = z.object({
  enabled: z.boolean(),
  minAmount: money,
  /** CI Points credited per ₹1 of bill paid (0.1 = 1 point per ₹10). */
  ciPointsPerRupeePaid: z.number().min(0).max(10),
  slabs: z.array(cashbackSlabSchema).min(1).max(50),
  /**
   * "fixed" (default, legacy): cashback = slab.cashbackDefault, points = bill × ciPointsPerRupeePaid.
   * "scale": cashback and CI Points both scale linearly across the slab between their min and max
   *          (bigger bill within a slab → more), using the slab's ciPointsMin/ciPointsMax.
   */
  slabMode: z.enum(["fixed", "scale"]).optional(),
  /**
   * Max rewarded payments below ₹50 per user for this channel (anti-farming for tiny payments).
   * Absent = no limit. Utility bills keep their historical limit of 2 in the credit path.
   */
  maxRewardedBelow50PerUser: z.number().int().min(0).max(1000).optional(),
});

export const rewardConfigSchema = z.object({
  global: z.object({
    ciPointsPerRupee: z.literal(CI_POINTS_PER_RUPEE_INVARIANT),
    productGstPercent: pct(40),
    servicesGstPercent: pct(40),
    killSwitch: z.object({ mall: z.boolean(), pay: z.boolean() }),
  }),
  mall: z.object({
    enabled: z.boolean(),
    buyerPlatformFee: money,
    sellerPlatformFeePerItem: money,
    successChargePercentOfGsv: pct(20),
    shippingPerItemDefault: money,
    tdsPercentOfGross: pct(5),
    tcsPercentOfNetBase: pct(5),
    defaultCommissionPercentOfNetBase: pct(80),
    specialCommissionPercentOfNetBase: pct(80),
    rewardRatePercent: z.object({ normal: pct(40), special: pct(40) }),
    specialSellerCashbackMultiplier: z.number().min(1).max(10),
    cashbackSlabs: z.array(cashbackSlabSchema).min(1).max(50),
    rewardHoldDays: z.number().int().min(0).max(90),
    perUserMonthlyCapRupees: money.nullable(),
    redemptionMallCommissionPercent: pct(90),
  }),
  pay: z.object({
    creditCard: payChannelSchema,
    utility: payChannelSchema,
    perUserMonthlyCapRupees: money.nullable(),
    tierThresholds: z.object({ premium: money, vip: money }),
  }),
  budget: z.object({
    monthlyRewardBudgetRupees: money.nullable(),
    alertAtPercent: pct(100),
    hardStopAtPercent: pct(200),
  }),
});
export type RewardConfig = z.infer<typeof rewardConfigSchema>;

/** Slabs must be sorted, contiguous (next.min = prev.max + 1 or prev.max + 0.01), non-overlapping, last open-ended. */
function slabIssues(slabs: CashbackSlab[], path: string): string[] {
  const issues: string[] = [];
  slabs.forEach((s, i) => {
    const at = `${path}[${i}]`;
    if (s.max !== null && s.max < s.min) issues.push(`${at}: max is below min`);
    if (!(s.cashbackMin <= s.cashbackDefault && s.cashbackDefault <= s.cashbackMax)) {
      issues.push(`${at}: cashbackDefault must be between cashbackMin and cashbackMax`);
    }
    if (i < slabs.length - 1 && s.max === null) issues.push(`${at}: only the last slab may have no upper limit`);
    if (i > 0) {
      const prev = slabs[i - 1];
      if (prev.max !== null) {
        if (s.min <= prev.max) issues.push(`${at}: overlaps previous slab (min ${s.min} ≤ ${prev.max})`);
        if (s.min - prev.max > 1) issues.push(`${at}: gap between ₹${prev.max} and ₹${s.min}`);
      }
    }
  });
  if (slabs.length && slabs[slabs.length - 1].max !== null) {
    issues.push(`${path}: last slab must have no upper limit (max = null)`);
  }
  return issues;
}

/** In "scale" mode every slab needs a valid CI Points range. */
function scaleModeIssues(ch: z.infer<typeof payChannelSchema>, path: string): string[] {
  if (ch.slabMode !== "scale") return [];
  const issues: string[] = [];
  ch.slabs.forEach((s, i) => {
    const at = `${path}.slabs[${i}]`;
    if (s.ciPointsMin === undefined || s.ciPointsMax === undefined) {
      issues.push(`${at}: ciPointsMin and ciPointsMax are required when slabMode is "scale"`);
    } else if (s.ciPointsMin > s.ciPointsMax) {
      issues.push(`${at}: ciPointsMin must be ≤ ciPointsMax`);
    }
  });
  return issues;
}

export type ValidationResult =
  | { ok: true; config: RewardConfig }
  | { ok: false; errors: string[] };

export function validateRewardConfig(input: unknown): ValidationResult {
  const parsed = rewardConfigSchema.safeParse(input);
  if (!parsed.success) {
    return {
      ok: false,
      errors: parsed.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`),
    };
  }
  const c = parsed.data;
  const errors = [
    ...slabIssues(c.mall.cashbackSlabs, "mall.cashbackSlabs"),
    ...slabIssues(c.pay.creditCard.slabs, "pay.creditCard.slabs"),
    ...slabIssues(c.pay.utility.slabs, "pay.utility.slabs"),
    ...scaleModeIssues(c.pay.creditCard, "pay.creditCard"),
    ...scaleModeIssues(c.pay.utility, "pay.utility"),
  ];
  if (c.pay.tierThresholds.vip < c.pay.tierThresholds.premium) {
    errors.push("pay.tierThresholds: vip must be ≥ premium");
  }
  return errors.length ? { ok: false, errors } : { ok: true, config: c };
}

/**
 * Version 1 seed — reproduces the previously hard-coded logic in rewardsCalc.service.ts
 * and the seller-payout HTML simulator exactly.
 */
/**
 * Official Cikka Pay CREDIT CARD reward table (cashback ₹ and CI Points per payment).
 * Used with slabMode "scale": values scale with the amount inside each slab.
 * Slabs are contiguous (₹10.01 starts slab 2) so paise amounts always land in a slab.
 */
export const CREDIT_CARD_TABLE_SLABS: CashbackSlab[] = [
  { min: 0, max: 10, cashbackMin: 0, cashbackMax: 0, cashbackDefault: 0, ciPointsMin: 15, ciPointsMax: 15, label: "₹1 – ₹10" },
  { min: 10.01, max: 50, cashbackMin: 2, cashbackMax: 5, cashbackDefault: 2, ciPointsMin: 15, ciPointsMax: 15, label: "₹11 – ₹50" },
  { min: 50.01, max: 100, cashbackMin: 5, cashbackMax: 6, cashbackDefault: 5, ciPointsMin: 20, ciPointsMax: 20, label: "₹51 – ₹100" },
  { min: 100.01, max: 1000, cashbackMin: 6, cashbackMax: 8, cashbackDefault: 6, ciPointsMin: 45, ciPointsMax: 55, label: "₹101 – ₹1,000" },
  { min: 1000.01, max: 5000, cashbackMin: 10, cashbackMax: 11, cashbackDefault: 10, ciPointsMin: 60, ciPointsMax: 75, label: "₹1,001 – ₹5,000" },
  { min: 5000.01, max: 10000, cashbackMin: 12, cashbackMax: 15, cashbackDefault: 12, ciPointsMin: 100, ciPointsMax: 180, label: "₹5,001 – ₹10,000" },
  { min: 10000.01, max: 25000, cashbackMin: 16, cashbackMax: 18, cashbackDefault: 16, ciPointsMin: 180, ciPointsMax: 240, label: "₹10,001 – ₹25,000" },
  { min: 25000.01, max: 50000, cashbackMin: 19, cashbackMax: 22, cashbackDefault: 19, ciPointsMin: 240, ciPointsMax: 310, label: "₹25,001 – ₹50,000" },
  { min: 50000.01, max: 75000, cashbackMin: 23, cashbackMax: 30, cashbackDefault: 23, ciPointsMin: 310, ciPointsMax: 330, label: "₹50,001 – ₹75,000" },
  { min: 75000.01, max: 100000, cashbackMin: 31, cashbackMax: 32, cashbackDefault: 31, ciPointsMin: 330, ciPointsMax: 360, label: "₹75,001 – ₹1,00,000" },
  { min: 100000.01, max: null, cashbackMin: 33, cashbackMax: 34, cashbackDefault: 33, ciPointsMin: 360, ciPointsMax: 410, label: "> ₹1,00,000" },
];

/** Cikka Pay credit card channel (Table A, scale mode). The ≤ ₹50 limit is enforced in billpayRewards.service (2 in total across both tables). */
export const CREDIT_CARD_TABLE_CHANNEL = {
  enabled: true,
  minAmount: 1,
  ciPointsPerRupeePaid: 0.1, // unused in scale mode; kept for schema compatibility
  slabs: CREDIT_CARD_TABLE_SLABS,
  slabMode: "scale" as const,
  maxRewardedBelow50PerUser: 2,
};
/**
 * Official Cikka Pay UTILITY reward table (Table B): electricity, recharge, FASTag, loan, insurance, NCMC, OTT, …
 * Scale mode, contiguous slabs.
 */
export const UTILITY_TABLE_SLABS: CashbackSlab[] = [
  { min: 0, max: 50, cashbackMin: 0, cashbackMax: 0, cashbackDefault: 0, ciPointsMin: 15, ciPointsMax: 15, label: "₹1 – ₹50" },
  { min: 50.01, max: 200, cashbackMin: 1, cashbackMax: 3, cashbackDefault: 1, ciPointsMin: 15, ciPointsMax: 20, label: "₹51 – ₹200" },
  { min: 200.01, max: 500, cashbackMin: 4, cashbackMax: 5, cashbackDefault: 4, ciPointsMin: 30, ciPointsMax: 35, label: "₹201 – ₹500" },
  { min: 500.01, max: 800, cashbackMin: 5, cashbackMax: 6, cashbackDefault: 5, ciPointsMin: 38, ciPointsMax: 42, label: "₹501 – ₹800" },
  { min: 800.01, max: 1100, cashbackMin: 5, cashbackMax: 6, cashbackDefault: 5, ciPointsMin: 50, ciPointsMax: 57, label: "₹801 – ₹1,100" },
  { min: 1100.01, max: 1800, cashbackMin: 5, cashbackMax: 6, cashbackDefault: 5, ciPointsMin: 57, ciPointsMax: 65, label: "₹1,101 – ₹1,800" },
  { min: 1800.01, max: 2500, cashbackMin: 6, cashbackMax: 7, cashbackDefault: 6, ciPointsMin: 65, ciPointsMax: 70, label: "₹1,801 – ₹2,500" },
  { min: 2500.01, max: 4000, cashbackMin: 6, cashbackMax: 7, cashbackDefault: 6, ciPointsMin: 70, ciPointsMax: 75, label: "₹2,501 – ₹4,000" },
  { min: 4000.01, max: 9000, cashbackMin: 7, cashbackMax: 11, cashbackDefault: 7, ciPointsMin: 75, ciPointsMax: 90, label: "₹4,001 – ₹9,000" },
  { min: 9000.01, max: 12000, cashbackMin: 12, cashbackMax: 14, cashbackDefault: 12, ciPointsMin: 90, ciPointsMax: 150, label: "₹9,001 – ₹12,000" },
  { min: 12000.01, max: null, cashbackMin: 15, cashbackMax: 15, cashbackDefault: 15, ciPointsMin: 150, ciPointsMax: 220, label: "> ₹12,000" },
];

export const UTILITY_TABLE_CHANNEL = {
  enabled: true,
  minAmount: 1,
  ciPointsPerRupeePaid: 0.1, // unused in scale mode; kept for schema compatibility
  slabs: UTILITY_TABLE_SLABS,
  slabMode: "scale" as const,
  maxRewardedBelow50PerUser: 2,
};


const PAY_SLABS: CashbackSlab[] = [
  { min: 0, max: 99.99, cashbackMin: 2, cashbackMax: 2, cashbackDefault: 2, label: "< ₹100" },
  { min: 100, max: 500, cashbackMin: 4, cashbackMax: 6, cashbackDefault: 5, label: "₹100 – ₹500" },
  { min: 500.01, max: 3500, cashbackMin: 10, cashbackMax: 11, cashbackDefault: 10, label: "₹500 – ₹3,500" },
  { min: 3500.01, max: 10000, cashbackMin: 15, cashbackMax: 16, cashbackDefault: 15, label: "₹3,500 – ₹10,000" },
  { min: 10000.01, max: 50000, cashbackMin: 17, cashbackMax: 18, cashbackDefault: 17, label: "₹10,000 – ₹50,000" },
  { min: 50000.01, max: 100000, cashbackMin: 19, cashbackMax: 20, cashbackDefault: 19, label: "₹50,000 – ₹1,00,000" },
  { min: 100000.01, max: null, cashbackMin: 22, cashbackMax: 22, cashbackDefault: 22, label: "> ₹1,00,000" },
];

export const DEFAULT_REWARD_CONFIG: RewardConfig = {
  global: {
    ciPointsPerRupee: 6,
    productGstPercent: 18,
    servicesGstPercent: 18,
    killSwitch: { mall: false, pay: false },
  },
  mall: {
    enabled: true,
    buyerPlatformFee: 9.99,
    sellerPlatformFeePerItem: 15,
    successChargePercentOfGsv: 2,
    shippingPerItemDefault: 55,
    tdsPercentOfGross: 0.1,
    tcsPercentOfNetBase: 0.5,
    defaultCommissionPercentOfNetBase: 22,
    specialCommissionPercentOfNetBase: 42,
    rewardRatePercent: { normal: 8.5, special: 25 },
    specialSellerCashbackMultiplier: 2,
    cashbackSlabs: [
      { min: 0, max: 100, cashbackMin: 1, cashbackMax: 2, cashbackDefault: 2, label: "≤ ₹100" },
      { min: 100.01, max: 500, cashbackMin: 6, cashbackMax: 8, cashbackDefault: 7, label: "₹101 – ₹500" },
      { min: 500.01, max: 2000, cashbackMin: 10, cashbackMax: 15, cashbackDefault: 12, label: "₹501 – ₹2,000" },
      { min: 2000.01, max: 5000, cashbackMin: 17, cashbackMax: 25, cashbackDefault: 21, label: "₹2,001 – ₹5,000" },
      { min: 5000.01, max: null, cashbackMin: 30, cashbackMax: 30, cashbackDefault: 30, label: "> ₹5,000" },
    ],
    rewardHoldDays: 7,
    perUserMonthlyCapRupees: null,
    redemptionMallCommissionPercent: 22,
  },
  pay: {
    creditCard: CREDIT_CARD_TABLE_CHANNEL,
    utility: UTILITY_TABLE_CHANNEL,
    perUserMonthlyCapRupees: null,
    tierThresholds: { premium: 20000, vip: 50000 },
  },
  budget: {
    monthlyRewardBudgetRupees: null,
    alertAtPercent: 80,
    hardStopAtPercent: 100,
  },
};

/** Subset safe to expose to the app (no commission / tax / margin internals). */
export function publicRewardConfig(c: RewardConfig) {
  return {
    ciPointsPerRupee: c.global.ciPointsPerRupee,
    mall: {
      enabled: c.mall.enabled && !c.global.killSwitch.mall,
      buyerPlatformFee: c.mall.buyerPlatformFee,
      buyerPlatformFeeGstPercent: c.global.servicesGstPercent,
      rewardRatePercent: c.mall.rewardRatePercent,
      specialSellerCashbackMultiplier: c.mall.specialSellerCashbackMultiplier,
      cashbackSlabs: c.mall.cashbackSlabs,
      rewardHoldDays: c.mall.rewardHoldDays,
    },
    pay: {
      enabled: !c.global.killSwitch.pay,
      creditCard: c.pay.creditCard,
      utility: c.pay.utility,
      tierThresholds: c.pay.tierThresholds,
    },
  };
}
