/**
 * Per-SKU listing terms (Section 1: seller submits price, tier/commission, actual weight,
 * pickup warehouse and Return / Exchange / Non-returnable policy; admin approves or declines).
 */

export const RETURN_POLICIES = {
  "7_DAY_RETURN": { label: "7 Days Return", subtitle: "Easy pickup", returnable: true, exchangeOnly: false, days: 7 },
  "15_DAY_RETURN": { label: "15 Days Return", subtitle: "Easy pickup", returnable: true, exchangeOnly: false, days: 15 },
  "30_DAY_RETURN": { label: "30 Days Return", subtitle: "Easy pickup", returnable: true, exchangeOnly: false, days: 30 },
  "7_DAY_EXCHANGE": { label: "7 Days Exchange", subtitle: "Exchange only", returnable: true, exchangeOnly: true, days: 7 },
  NON_RETURNABLE: { label: "Non-Returnable", subtitle: "No returns or exchange", returnable: false, exchangeOnly: false, days: 0 },
} as const;
export type ReturnPolicyCode = keyof typeof RETURN_POLICIES;

export const SELLER_TIERS = {
  NORMAL: { commissionRate: 22 },
  SPECIAL: { commissionRate: 42 },
} as const;
export type SellerTier = keyof typeof SELLER_TIERS;

export function isReturnPolicy(v: unknown): v is ReturnPolicyCode {
  return typeof v === "string" && Object.prototype.hasOwnProperty.call(RETURN_POLICIES, v);
}
export function isSellerTier(v: unknown): v is SellerTier {
  return typeof v === "string" && Object.prototype.hasOwnProperty.call(SELLER_TIERS, v);
}

export interface PickupAddressInput {
  line1: string;
  city: string;
  state: string;
  pincode: string;
}

/** null → use the seller's registered pickup address. Throws on a half-filled address. */
export function parsePickupAddress(raw: unknown): PickupAddressInput | null {
  if (raw === null || raw === undefined || raw === "") return null;
  if (typeof raw !== "object") throw new Error("Invalid pickup warehouse");
  const r = raw as Record<string, unknown>;
  const line1 = String(r.line1 ?? "").trim();
  const city = String(r.city ?? "").trim();
  const state = String(r.state ?? "").trim();
  const pincode = String(r.pincode ?? "").replace(/\D/g, "");
  if (!line1 && !city && !state && !pincode) return null;
  if (!line1 || !city || !state || pincode.length !== 6) {
    throw new Error("Pickup warehouse needs address, city, state and a 6-digit pincode");
  }
  return { line1: line1.slice(0, 200), city: city.slice(0, 80), state: state.slice(0, 80), pincode };
}

/** Fields a seller may set on a SKU. Everything else in the request body is ignored. */
const SELLER_FIELDS = [
  "name",
  "brandName",
  "sku",
  "category",
  "description",
  "mrp",
  "price",
  "gstSlab",
  "stockQty",
  "lowStockThreshold",
  "weightGrams",
  "dimLengthCm",
  "dimWidthCm",
  "dimHeightCm",
  "fulfillmentType",
  "dispatchDays",
  "imageUrls",
  "videoUrl",
] as const;

/** Changing any of these on a live SKU sends it back to admin review. */
export const REVIEWED_FIELDS = [
  "name",
  "category",
  "description",
  "imageUrls",
  "videoUrl",
  "weightGrams",
  "returnPolicy",
  "sellerTier",
  "pickupAddress",
] as const;

export function pickSellerProductFields(body: Record<string, any>): Record<string, any> {
  const out: Record<string, any> = {};
  for (const k of SELLER_FIELDS) if (body[k] !== undefined) out[k] = body[k];

  if (body.returnPolicy !== undefined) {
    if (!isReturnPolicy(body.returnPolicy)) throw new Error("Choose a valid return / exchange policy");
    out.returnPolicy = body.returnPolicy;
  }
  if (body.sellerTier !== undefined) {
    if (!isSellerTier(body.sellerTier)) throw new Error("Choose a valid seller tier");
    out.sellerTier = body.sellerTier;
    out.commissionRate = SELLER_TIERS[body.sellerTier as SellerTier].commissionRate;
  }
  if (body.pickupAddress !== undefined) {
    out.pickupAddress = parsePickupAddress(body.pickupAddress);
  }
  if (out.weightGrams !== undefined) {
    const w = Number(out.weightGrams);
    if (!Number.isFinite(w) || w <= 0 || w > 100_000) throw new Error("Enter the product's actual weight in grams");
    out.weightGrams = Math.round(w);
  }
  return out;
}

const norm = (v: unknown) => JSON.stringify(v ?? null);

/** True when a live SKU's update touches something admin has to re-check. */
export function needsReReview(existing: Record<string, any>, next: Record<string, any>): boolean {
  return REVIEWED_FIELDS.some((k) => {
    if (next[k] === undefined) return false;
    if (k === "pickupAddress") {
      const a = existing.pickupAddress as any;
      const b = next.pickupAddress as any;
      const strip = (x: any) => (x ? { line1: x.line1, city: x.city, state: x.state, pincode: x.pincode } : null);
      return norm(strip(a)) !== norm(strip(b));
    }
    if (k === "weightGrams") return Number(existing.weightGrams ?? 0) !== Number(next.weightGrams ?? 0);
    return norm(existing[k]) !== norm(next[k]);
  });
}
