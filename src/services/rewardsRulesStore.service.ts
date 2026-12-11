import fs from "fs";
import path from "path";

export type RewardChannel = "CIKKAMALL" | "CIKKAPAY_CC" | "CIKKAPAY_UTILITY";
export type RewardTier = "STANDARD" | "PREMIUM" | "VIP" | "ELITE";

export interface DynamicRewardRule {
  id: string;
  channel: RewardChannel;
  slabCode: string;
  label: string;
  minAmount: number;
  maxAmount: number | null;
  cashbackMin: number;
  cashbackMax: number;
  ciPointsMin: number;
  ciPointsMax: number;
  multiplier: number;
  tier: RewardTier;
  isActive: boolean;
  updatedAt: string;
}

const STORE_FILE = path.resolve(process.cwd(), "data", "reward-rules.json");
const NOW = new Date().toISOString();

const DEFAULT_RULES: DynamicRewardRule[] = [
  // Cikka Mall (Exact logic from Cikka E-Commerce Ledger & Seller Payout Engine)
  { id: "mall-1", channel: "CIKKAMALL", slabCode: "MALL_NORMAL", label: "Normal Seller (8.5% of GSV · 22% Comm)", minAmount: 1, maxAmount: 5000, cashbackMin: 8.5, cashbackMax: 8.5, ciPointsMin: 51, ciPointsMax: 2040, multiplier: 1, tier: "STANDARD", isActive: true, updatedAt: NOW },
  { id: "mall-2", channel: "CIKKAMALL", slabCode: "MALL_2X", label: "Multi-Item / 2x Qty (10% of GSV · 20% Comm)", minAmount: 1500, maxAmount: 5000, cashbackMin: 10, cashbackMax: 10, ciPointsMin: 900, ciPointsMax: 1800, multiplier: 1, tier: "PREMIUM", isActive: true, updatedAt: NOW },
  { id: "mall-3", channel: "CIKKAMALL", slabCode: "MALL_LUXURY", label: "Luxury Order (20% of GSV · 35% Comm)", minAmount: 5001, maxAmount: 25000, cashbackMin: 20, cashbackMax: 20, ciPointsMin: 6000, ciPointsMax: 12000, multiplier: 1, tier: "VIP", isActive: true, updatedAt: NOW },
  { id: "mall-4", channel: "CIKKAMALL", slabCode: "MALL_SPECIAL", label: "Special Seller (25% of GSV · 42% Comm)", minAmount: 1, maxAmount: null, cashbackMin: 25, cashbackMax: 25, ciPointsMin: 1500, ciPointsMax: 9000, multiplier: 2, tier: "ELITE", isActive: true, updatedAt: NOW },
  // Cikka Pay Credit Card
  { id: "cc-s1", channel: "CIKKAPAY_CC", slabCode: "S1", label: "CC Slab 1 (₹1 - ₹10)", minAmount: 1, maxAmount: 10, cashbackMin: 0, cashbackMax: 0, ciPointsMin: 15, ciPointsMax: 15, multiplier: 1, tier: "STANDARD", isActive: true, updatedAt: NOW },
  { id: "cc-s2", channel: "CIKKAPAY_CC", slabCode: "S2", label: "CC Slab 2 (₹11 - ₹50)", minAmount: 11, maxAmount: 50, cashbackMin: 2, cashbackMax: 5, ciPointsMin: 15, ciPointsMax: 15, multiplier: 1, tier: "STANDARD", isActive: true, updatedAt: NOW },
  { id: "cc-s3", channel: "CIKKAPAY_CC", slabCode: "S3", label: "CC Slab 3 (₹51 - ₹100)", minAmount: 51, maxAmount: 100, cashbackMin: 5, cashbackMax: 6, ciPointsMin: 20, ciPointsMax: 20, multiplier: 1, tier: "STANDARD", isActive: true, updatedAt: NOW },
  { id: "cc-s4", channel: "CIKKAPAY_CC", slabCode: "S4", label: "CC Slab 4 (₹101 - ₹1,000)", minAmount: 101, maxAmount: 1000, cashbackMin: 6, cashbackMax: 8, ciPointsMin: 45, ciPointsMax: 55, multiplier: 1, tier: "STANDARD", isActive: true, updatedAt: NOW },
  { id: "cc-s5", channel: "CIKKAPAY_CC", slabCode: "S5", label: "CC Slab 5 (₹1,001 - ₹5,000)", minAmount: 1001, maxAmount: 5000, cashbackMin: 10, cashbackMax: 11, ciPointsMin: 60, ciPointsMax: 75, multiplier: 1, tier: "STANDARD", isActive: true, updatedAt: NOW },
  { id: "cc-s6", channel: "CIKKAPAY_CC", slabCode: "S6", label: "CC Slab 6 (₹5,001 - ₹10,000)", minAmount: 5001, maxAmount: 10000, cashbackMin: 12, cashbackMax: 15, ciPointsMin: 100, ciPointsMax: 180, multiplier: 1, tier: "PREMIUM", isActive: true, updatedAt: NOW },
  { id: "cc-s7", channel: "CIKKAPAY_CC", slabCode: "S7", label: "CC Slab 7 (₹10,001 - ₹25,000)", minAmount: 10001, maxAmount: 25000, cashbackMin: 16, cashbackMax: 18, ciPointsMin: 180, ciPointsMax: 240, multiplier: 1, tier: "PREMIUM", isActive: true, updatedAt: NOW },
  { id: "cc-s8", channel: "CIKKAPAY_CC", slabCode: "S8", label: "CC Slab 8 (₹25,001 - ₹50,000)", minAmount: 25001, maxAmount: 50000, cashbackMin: 19, cashbackMax: 22, ciPointsMin: 240, ciPointsMax: 310, multiplier: 1, tier: "VIP", isActive: true, updatedAt: NOW },
  { id: "cc-s9", channel: "CIKKAPAY_CC", slabCode: "S9", label: "CC Slab 9 (₹50,001 - ₹75,000)", minAmount: 50001, maxAmount: 75000, cashbackMin: 23, cashbackMax: 30, ciPointsMin: 310, ciPointsMax: 330, multiplier: 1, tier: "VIP", isActive: true, updatedAt: NOW },
  { id: "cc-s10", channel: "CIKKAPAY_CC", slabCode: "S10", label: "CC Slab 10 (₹75,001 - ₹1,00,000)", minAmount: 75001, maxAmount: 100000, cashbackMin: 31, cashbackMax: 32, ciPointsMin: 330, ciPointsMax: 360, multiplier: 1, tier: "ELITE", isActive: true, updatedAt: NOW },
  { id: "cc-s11", channel: "CIKKAPAY_CC", slabCode: "S11", label: "CC Slab 11 (> ₹1,00,000)", minAmount: 100001, maxAmount: null, cashbackMin: 33, cashbackMax: 34, ciPointsMin: 360, ciPointsMax: 410, multiplier: 1, tier: "ELITE", isActive: true, updatedAt: NOW },
  // Cikka Pay Utility
  { id: "util-u1", channel: "CIKKAPAY_UTILITY", slabCode: "U1", label: "Utility 1 (₹50 - ₹200)", minAmount: 50, maxAmount: 200, cashbackMin: 3, cashbackMax: 4, ciPointsMin: 15, ciPointsMax: 20, multiplier: 1, tier: "STANDARD", isActive: true, updatedAt: NOW },
  { id: "util-u2", channel: "CIKKAPAY_UTILITY", slabCode: "U2", label: "Utility 2 (₹201 - ₹500)", minAmount: 201, maxAmount: 500, cashbackMin: 4, cashbackMax: 5, ciPointsMin: 30, ciPointsMax: 35, multiplier: 1, tier: "STANDARD", isActive: true, updatedAt: NOW },
  { id: "util-u3", channel: "CIKKAPAY_UTILITY", slabCode: "U3", label: "Utility 3 (₹501 - ₹800)", minAmount: 501, maxAmount: 800, cashbackMin: 5, cashbackMax: 6, ciPointsMin: 38, ciPointsMax: 42, multiplier: 1, tier: "STANDARD", isActive: true, updatedAt: NOW },
  { id: "util-u4", channel: "CIKKAPAY_UTILITY", slabCode: "U4", label: "Utility 4 (₹801 - ₹1,100)", minAmount: 801, maxAmount: 1100, cashbackMin: 5, cashbackMax: 6, ciPointsMin: 50, ciPointsMax: 57, multiplier: 1, tier: "STANDARD", isActive: true, updatedAt: NOW },
  { id: "util-u5", channel: "CIKKAPAY_UTILITY", slabCode: "U5", label: "Utility 5 (₹1,101 - ₹1,800)", minAmount: 1101, maxAmount: 1800, cashbackMin: 5, cashbackMax: 6, ciPointsMin: 57, ciPointsMax: 65, multiplier: 1, tier: "STANDARD", isActive: true, updatedAt: NOW },
  { id: "util-u6", channel: "CIKKAPAY_UTILITY", slabCode: "U6", label: "Utility 6 (₹1,801 - ₹2,500)", minAmount: 1801, maxAmount: 2500, cashbackMin: 6, cashbackMax: 7, ciPointsMin: 65, ciPointsMax: 70, multiplier: 1, tier: "PREMIUM", isActive: true, updatedAt: NOW },
  { id: "util-u7", channel: "CIKKAPAY_UTILITY", slabCode: "U7", label: "Utility 7 (₹2,501 - ₹4,000)", minAmount: 2501, maxAmount: 4000, cashbackMin: 6, cashbackMax: 7, ciPointsMin: 70, ciPointsMax: 75, multiplier: 1, tier: "PREMIUM", isActive: true, updatedAt: NOW },
  { id: "util-u8", channel: "CIKKAPAY_UTILITY", slabCode: "U8", label: "Utility 8 (₹4,001 - ₹9,000)", minAmount: 4001, maxAmount: 9000, cashbackMin: 7, cashbackMax: 11, ciPointsMin: 75, ciPointsMax: 90, multiplier: 1, tier: "VIP", isActive: true, updatedAt: NOW },
  { id: "util-u9", channel: "CIKKAPAY_UTILITY", slabCode: "U9", label: "Utility 9 (₹9,001 - ₹12,000)", minAmount: 9001, maxAmount: 12000, cashbackMin: 12, cashbackMax: 14, ciPointsMin: 90, ciPointsMax: 150, multiplier: 1, tier: "VIP", isActive: true, updatedAt: NOW },
  { id: "util-u10", channel: "CIKKAPAY_UTILITY", slabCode: "U10", label: "Utility 10 (> ₹12,000)", minAmount: 12001, maxAmount: null, cashbackMin: 15, cashbackMax: 15, ciPointsMin: 150, ciPointsMax: 220, multiplier: 1, tier: "ELITE", isActive: true, updatedAt: NOW },
];

let cachedRules: DynamicRewardRule[] | null = null;

function loadRules(): DynamicRewardRule[] {
  if (cachedRules) return cachedRules;
  try {
    if (fs.existsSync(STORE_FILE)) {
      const raw = fs.readFileSync(STORE_FILE, "utf-8");
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed) && parsed.length > 0) {
        cachedRules = parsed;
        return cachedRules;
      }
    }
  } catch {
    // Fall back to defaults
  }
  cachedRules = [...DEFAULT_RULES];
  return cachedRules;
}

function saveRules(rules: DynamicRewardRule[]): void {
  cachedRules = rules;
  try {
    const dir = path.dirname(STORE_FILE);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(STORE_FILE, JSON.stringify(rules, null, 2), "utf-8");
  } catch {
    // Keep in-memory cache even if disk write fails
  }
}

export const rewardsRulesStore = {
  getAll(): DynamicRewardRule[] {
    return loadRules();
  },
  getActiveByChannel(channel: RewardChannel): DynamicRewardRule[] {
    return loadRules().filter((r) => r.channel === channel && r.isActive);
  },
  updateRule(id: string, patch: Partial<DynamicRewardRule>): DynamicRewardRule | null {
    const rules = loadRules();
    const idx = rules.findIndex((r) => r.id === id);
    if (idx === -1) return null;
    const updated: DynamicRewardRule = {
      ...rules[idx],
      ...patch,
      id: rules[idx].id,
      updatedAt: new Date().toISOString(),
    };
    const next = [...rules];
    next[idx] = updated;
    saveRules(next);
    return updated;
  },
  createRule(rule: Omit<DynamicRewardRule, "id" | "updatedAt">): DynamicRewardRule {
    const rules = loadRules();
    const created: DynamicRewardRule = {
      ...rule,
      id: `rule-${Date.now()}`,
      updatedAt: new Date().toISOString(),
    };
    saveRules([...rules, created]);
    return created;
  },
  deleteRule(id: string): boolean {
    const rules = loadRules();
    const next = rules.filter((r) => r.id !== id);
    if (next.length === rules.length) return false;
    saveRules(next);
    return true;
  },
};
