import { describe, expect, it } from "vitest";
import { needsReReview, parsePickupAddress, pickSellerProductFields } from "../../services/productListing.service";

describe("SKU listing terms", () => {
  it("keeps only seller-editable fields (no status / sellerId / loyalty injection)", () => {
    const out = pickSellerProductFields({
      name: "Tee",
      price: 499,
      weightGrams: "250",
      returnPolicy: "7_DAY_EXCHANGE",
      sellerTier: "SPECIAL",
      status: "ACTIVE",
      sellerId: "someone-else",
      loyaltyPoints: 99999,
      rejectionReason: null,
    });
    expect(out).toMatchObject({ name: "Tee", price: 499, weightGrams: 250, returnPolicy: "7_DAY_EXCHANGE", sellerTier: "SPECIAL", commissionRate: 42 });
    expect(out).not.toHaveProperty("status");
    expect(out).not.toHaveProperty("sellerId");
    expect(out).not.toHaveProperty("loyaltyPoints");
  });

  it("tier sets the commission (Normal 22%, Special 42%)", () => {
    expect(pickSellerProductFields({ sellerTier: "NORMAL" }).commissionRate).toBe(22);
    expect(pickSellerProductFields({ sellerTier: "SPECIAL" }).commissionRate).toBe(42);
    expect(() => pickSellerProductFields({ sellerTier: "GOLD" })).toThrow();
  });

  it("rejects unknown return policies and bad weights", () => {
    expect(() => pickSellerProductFields({ returnPolicy: "LIFETIME" })).toThrow();
    expect(() => pickSellerProductFields({ weightGrams: 0 })).toThrow();
    expect(() => pickSellerProductFields({ weightGrams: "abc" })).toThrow();
  });

  it("pickup warehouse: empty means seller default, partial is an error", () => {
    expect(parsePickupAddress(null)).toBeNull();
    expect(parsePickupAddress({ line1: "", city: "", state: "", pincode: "" })).toBeNull();
    expect(parsePickupAddress({ line1: "12 MG Rd", city: "Pune", state: "MH", pincode: "411 001" })).toEqual({
      line1: "12 MG Rd",
      city: "Pune",
      state: "MH",
      pincode: "411001",
    });
    expect(() => parsePickupAddress({ line1: "12 MG Rd", city: "Pune", state: "", pincode: "411001" })).toThrow();
    expect(() => parsePickupAddress({ line1: "x", city: "y", state: "z", pincode: "1234" })).toThrow();
  });

  it("material edits to a live SKU need re-review; stock/price don't", () => {
    const live = {
      name: "Tee",
      category: "Fashion",
      description: "d",
      imageUrls: ["a", "b"],
      weightGrams: 250,
      returnPolicy: "7_DAY_RETURN",
      sellerTier: "NORMAL",
      pickupAddress: { line1: "x", city: "y", state: "z", pincode: "411001", shipwayWarehouseId: "W1" },
    };
    expect(needsReReview(live, { stockQty: 50, price: 399 })).toBe(false);
    expect(needsReReview(live, { name: "Tee", weightGrams: 250 })).toBe(false);
    // cached warehouse id on the stored address is not a change
    expect(needsReReview(live, { pickupAddress: { line1: "x", city: "y", state: "z", pincode: "411001" } })).toBe(false);
    expect(needsReReview(live, { returnPolicy: "NON_RETURNABLE" })).toBe(true);
    expect(needsReReview(live, { sellerTier: "SPECIAL" })).toBe(true);
    expect(needsReReview(live, { imageUrls: ["a", "c"] })).toBe(true);
    expect(needsReReview(live, { weightGrams: 900 })).toBe(true);
    expect(needsReReview(live, { pickupAddress: null })).toBe(true);
  });
});
