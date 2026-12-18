import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  cfg: { isProduction: true } as any,
  products: [] as any[],
  settlements: [] as any[],
  orders: [] as any[],
  refunds: new Map<string, number>(), // reversalKey -> provider calls
  rzpCalls: [] as any[],
  rates: [] as any[],
  ratesFail: false,
}));

vi.mock("../../config/env", () => ({ config: h.cfg }));
vi.mock("../../config/prisma", () => ({
  prisma: {
    product: { findMany: async () => h.products },
    order: { findMany: async ({ where }: any) => h.orders },
    orderItem: { findMany: async () => [{ quantity: 2, product: { weightGrams: 300 } }] },
    settlement: {
      findFirst: async () => h.settlements[0] ?? null,
      update: async ({ data }: any) => Object.assign(h.settlements[0], data),
    },
  },
}));
vi.mock("../../services/wallet.service", () => ({ walletService: { creditPoints: vi.fn() } }));
vi.mock("../../services/mallCashback.service", () => ({
  getMallCashbackUsedForOrder: vi.fn(), restoreMallCashbackForOrder: vi.fn(async () => 0),
}));
vi.mock("../../services/orderRewardsReversal.service", () => ({
  paymentOrderIdOf: (n: string) => n.replace(/-\d+$/, ""),
  reverseMallPurchaseRewards: vi.fn(async () => ({ pointsReversed: 0, cashbackReversed: 0, pointsShortfall: 0, cashShortfallPaise: 0 })),
}));
vi.mock("../../services/orderReversalHooks.service", () => ({ onOrderReversed: vi.fn() }));
vi.mock("../../services/refundClaim.service", () => ({
  // Same contract as the real claim: a reversalKey reaches the provider at most once, later callers reuse it.
  issueRefundOnce: vi.fn(async (p: any) => {
    const seen = h.refunds.get(p.reversalKey) ?? 0;
    if (seen === 0) h.rzpCalls.push({ key: p.reversalKey, paise: p.amountPaise });
    h.refunds.set(p.reversalKey, seen + 1);
    return { success: true, providerId: `rfnd_${p.reversalKey}`, amountPaise: p.amountPaise, reused: seen > 0 };
  }),
  reverseTransferOnce: vi.fn(async () => ({ success: true, reused: false, amountPaise: 1 })),
}));
vi.mock("../../services/shipway.service", () => ({
  shipwayService: {
    getCarrierRates: async () => {
      if (h.ratesFail) throw new Error("shipway down");
      return { rate_card: h.rates };
    },
    selectOptimalCarrier: async () => null,
  },
}));
vi.mock("../../services/shipwayWarehouse.service", () => ({ ensureSellerShipwayWarehouse: async () => null }));

import { settleOrderCancellation, CART_PLATFORM_FEE_TOTAL } from "../../services/orderSettlement.service";
import { assertCartPurchasable, CheckoutError } from "../../services/checkoutGuard.service";
import { quoteSellerShipment } from "../../services/shippingQuote.service";
import { recordShippingVarianceAtPack } from "../../services/shippingVariance.service";
import { requirePhone, DEV_PLACEHOLDER_PHONE } from "../../utils/buyerPhone";

const okProduct = (o: any = {}) => ({
  id: "p1", name: "Shirt", status: "ACTIVE", stockQty: 5, weightGrams: 300, variants: [], seller: { isSuspended: false }, ...o,
});

beforeEach(() => {
  h.cfg.isProduction = true;
  h.products = [okProduct()];
  h.refunds.clear();
  h.rzpCalls = [];
  h.settlements = [];
  h.rates = [];
  h.ratesFail = false;
});

describe("flag 3: cart fee refunded once per payment", () => {
  it("two concurrent last-cancels refund the Rs11.79 fee exactly once", async () => {
    h.orders = [{ status: "CANCELLED" }, { status: "CANCELLED" }];
    const mk = (id: string, n: string) => ({ id, orderNumber: n, userId: "u", customerName: "x", totalAmount: 500 });
    h.settlements = [{ id: "s", grossSales: 500, razorpayPaymentId: "pay_1", transferStatus: "NONE", ledgerBreakdown: {} }];
    await Promise.all([
      settleOrderCancellation(mk("o1", "order_X-1"), "t"),
      settleOrderCancellation(mk("o2", "order_X-2"), "t"),
    ]);
    const feeCalls = h.rzpCalls.filter((c) => c.key.startsWith("CARTFEE:"));
    expect(feeCalls).toHaveLength(1);
    expect(feeCalls[0].key).toBe("CARTFEE:order_X");
    expect(feeCalls[0].paise).toBe(Math.round(CART_PLATFORM_FEE_TOTAL * 100));
    // the per-order item refunds never include the fee
    expect(h.rzpCalls.filter((c) => !c.key.startsWith("CARTFEE:")).every((c) => c.paise === 50000)).toBe(true);
  });

  it("no fee refund while another order of the cart is still live", async () => {
    h.orders = [{ status: "CANCELLED" }, { status: "PENDING" }];
    h.settlements = [{ id: "s", grossSales: 500, razorpayPaymentId: "pay_1", transferStatus: "NONE", ledgerBreakdown: {} }];
    await settleOrderCancellation({ id: "o1", orderNumber: "order_X-1", userId: "u", customerName: "x", totalAmount: 500 }, "t");
    expect(h.rzpCalls.some((c) => c.key.startsWith("CARTFEE:"))).toBe(false);
  });
});

describe("flag 30 / N7: checkout product guard", () => {
  it("accepts an active, in-stock, weighed product", async () => {
    await expect(assertCartPurchasable([{ productId: "p1", qty: 2 }])).resolves.toBeUndefined();
  });
  it.each([
    ["inactive", { status: "INACTIVE" }],
    ["out of stock", { stockQty: 0 }],
    ["suspended seller", { seller: { isSuspended: true } }],
  ])("rejects %s with PRODUCT_UNAVAILABLE (409)", async (_n, patch) => {
    h.products = [okProduct(patch)];
    await expect(assertCartPurchasable([{ productId: "p1", qty: 1 }])).rejects.toMatchObject({ code: "PRODUCT_UNAVAILABLE", httpStatus: 409 });
  });
  it("rejects qty above stock", async () => {
    await expect(assertCartPurchasable([{ productId: "p1", qty: 9 }])).rejects.toBeInstanceOf(CheckoutError);
  });
  it("rejects unknown product in production, allows it in dev", async () => {
    h.products = [];
    await expect(assertCartPurchasable([{ productId: "nope", qty: 1 }])).rejects.toMatchObject({ code: "PRODUCT_UNAVAILABLE" });
    h.cfg.isProduction = false;
    await expect(assertCartPurchasable([{ productId: "nope", qty: 1 }])).resolves.toBeUndefined();
  });
});

describe("flag 43: no silent 500 g", () => {
  it("production: missing weight fails with PRODUCT_WEIGHT_MISSING (guard and quote)", async () => {
    h.products = [okProduct({ weightGrams: null })];
    await expect(assertCartPurchasable([{ productId: "p1", qty: 1 }])).rejects.toMatchObject({ code: "PRODUCT_WEIGHT_MISSING" });
    await expect(quoteSellerShipment({ sellerId: "s", toPincode: "110001", items: [{ productId: "p1", qty: 1 }] }))
      .rejects.toMatchObject({ code: "PRODUCT_WEIGHT_MISSING" });
  });
  it("non-production keeps the 500 g fallback", async () => {
    h.cfg.isProduction = false;
    h.products = [okProduct({ weightGrams: null })];
    const q = await quoteSellerShipment({ sellerId: "s", toPincode: "110001", items: [{ productId: "p1", qty: 2 }] });
    expect(q.weightKg).toBe(1);
  });
});

describe("flag 42: shipping re-checked at Pack", () => {
  const order = { id: "o1", orderNumber: "order_X", pincode: "110001" };
  beforeEach(() => {
    h.settlements = [{ id: "s", ledgerBreakdown: { shipping: 55 } }];
  });
  it("records quoted, actual, variance and courier in ledgerBreakdown", async () => {
    h.rates = [{ courier_name: "Shipway Delhivery", delivery_charge: 80 }, { courier_name: "Xpressbees", delivery_charge: 60 }];
    const r = await recordShippingVarianceAtPack(order, "Delhivery", "560001");
    expect(r).toEqual({ recorded: true, variance: 25 });
    expect(h.settlements[0].ledgerBreakdown).toMatchObject({ quotedShipping: 55, actualShipping: 80, shippingVariance: 25, courier: "Delhivery" });
  });
  it("never throws and keeps the original when the re-quote fails", async () => {
    h.ratesFail = true;
    await expect(recordShippingVarianceAtPack(order, "Delhivery", "560001")).resolves.toEqual({ recorded: false });
    expect(h.settlements[0].ledgerBreakdown).toEqual({ shipping: 55 });
  });
});

describe("N8: no invented phone", () => {
  it("production without a real phone throws PHONE_REQUIRED", () => {
    expect(() => requirePhone("", null, "123")).toThrowError(/mobile number/);
    try { requirePhone(undefined); } catch (e: any) { expect(e.code).toBe("PHONE_REQUIRED"); }
  });
  it("uses the first valid real phone", () => {
    expect(requirePhone("bad", "+91 98111 22233")).toBe("9811122233");
  });
  it("non-production falls back to a dev placeholder only", () => {
    h.cfg.isProduction = false;
    expect(requirePhone(undefined)).toBe(DEV_PLACEHOLDER_PHONE);
    expect(DEV_PLACEHOLDER_PHONE).not.toMatch(/98765/);
  });
});
