import { beforeEach, describe, expect, it, vi } from "vitest";

const m = vi.hoisted(() => {
  const s: any = {};
  s.reset = () => {
    s.returnCreateData = null;
    s.pickupFails = false;
    s.stock = 5;
    s.orderCreateData = null;
    s.returnUpdates = [] as any[];
    s.bookCalls = 0;
    s.userNotifs = [] as any[];
  };
  s.reset();
  return s;
});

const deliveredAt = () => new Date(Date.now() - 2 * 86_400_000);
const baseOrder = (over: any = {}) => ({
  id: "o1", orderNumber: "order_ABC-1", userId: "u1", sellerId: "s1", status: "DELIVERED", deliveredAt: deliveredAt(),
  rewardLockedAt: null, isPointsRedemption: false, isReplacement: false, totalAmount: 1000, customerName: "A", customerPhone: "9999999999",
  customerEmail: null, customerCity: "Pune", pincode: "411001", shippingAddress: "addr",
  seller: { phone: "9888888888", businessName: "Biz", onboarding: null },
  items: [{ id: "i1", productId: "p1", variantId: null, quantity: 1, returnedQty: 0, unitPrice: 1000, product: { id: "p1", name: "Shoe", returnPolicy: "NON_RETURNABLE" } }],
  ...over,
});

vi.mock("../../config/prisma", () => {
  const mk = (tx: boolean) => ({
    $queryRaw: async () => [],
    $executeRaw: async () => 1,
    order: {
      findUnique: async () => baseOrder(),
      findUniqueOrThrow: async () => baseOrder(),
      updateMany: async () => ({ count: 1 }),
      count: async () => 0,
      create: async ({ data }: any) => { m.orderCreateData = data; return { id: "rep1", orderNumber: data.orderNumber, sellerId: data.sellerId, userId: data.userId, status: "PENDING" }; },
    },
    orderItem: {
      findUniqueOrThrow: async () => baseOrder().items[0],
      findMany: async () => [{ id: "i1", productId: "p1", quantity: 1, returnedQty: 0, unitPrice: 1000 }],
    },
    product: {
      findUnique: async () => ({ stockQty: m.stock }),
      updateMany: async () => ({ count: m.stock >= 1 ? 1 : 0 }),
    },
    return: {
      findMany: async () => [],
      findUniqueOrThrow: async () => ({
        id: "r1", orderId: "o1", productId: "p1", orderItemId: "i1", quantity: 1, isDamageClaim: true, resolution: "REPLACEMENT",
        replacementOrderId: null, evidencePhotos: [], order: baseOrder(), product: { name: "Shoe" },
        ...(m.returnCreateData || {}),
      }),
      create: async ({ data }: any) => { m.returnCreateData = { ...data, id: "r1", order: baseOrder(), product: { name: "Shoe" } }; return { ...m.returnCreateData, id: "r1" }; },
      updateMany: async () => ({ count: 1 }),
      update: async (a: any) => { m.returnUpdates.push(a); return {}; },
    },
    notification: { create: async () => ({}) },
    seller: { findUnique: async () => ({ phone: "9888888888", businessName: "Biz", onboarding: null }) },
    $transaction: async (fn: any) => fn(mk(true)),
  });
  return { prisma: mk(false) };
});
vi.mock("../../services/reversePickup.service", () => ({
  bookReversePickup: async () => { m.bookCalls++; if (m.pickupFails) throw new Error("no courier"); return { reverseAwb: "AWB1", courier: "X" }; },
  ReversePickupError: class extends Error {},
}));
vi.mock("../../services/meta-whatsapp.service", () => ({ metaWhatsAppService: { sendReturnRequestAlert: async () => ({ success: true, messageId: "w1" }) } }));
vi.mock("../../utils/userNotifications", () => ({ createUserNotificationSafely: async (n: any) => { m.userNotifs.push(n); return null; } }));
vi.mock("../../services/notificationTriggers.service", () => ({ notifyOrderMilestone: async () => null }));
vi.mock("../../services/mallCashback.service", () => ({ getMallCashbackUsedForOrder: async () => 0 }));
vi.mock("../../services/shipway.service", () => ({ shipwayService: {}, inferIndianStateFromPincode: () => "MH" }));
vi.mock("../../services/razorpayRoute.service", () => ({ razorpayRouteService: {} }));
vi.mock("../../services/razorpay.service", () => ({ razorpayService: {} }));
vi.mock("../../services/orderSettlement.service", () => ({ finalizeReturnRefund: vi.fn(), SettlementMissingError: class extends Error {} }));
vi.mock("../../services/refundClaim.service", () => ({ issueRefundOnce: vi.fn(), reverseTransferOnce: vi.fn() }));

import { ownReturnPhotoKey, validateDamagePhotos, isDamageReason } from "../../services/damageClaim.service";
import { evaluateDamageClaimEligibility, evaluateReturnEligibility, buildItemFlags } from "../../services/returnEligibility.service";
import { returnSlaAction } from "../../cron/return-seller-sla.cron";
import { createReturn } from "../../controllers/returns.controller";
import { createReplacementOrder } from "../../services/damageClaim.service";
import { isRealMoneyMallOrder, realMoneyMallOrderWhere } from "../../services/referral.service";

const BASE = "https://api.cikka.test";
const good = `${BASE}/api/files/returns/user-u1/123-a.jpg`;

describe("photo validation", () => {
  it("requires 1-2 photos", () => {
    expect((validateDamagePhotos(undefined, BASE) as any).code).toBe("PHOTOS_REQUIRED");
    expect((validateDamagePhotos([], BASE) as any).code).toBe("PHOTOS_REQUIRED");
    expect((validateDamagePhotos([good, good + "1", good + "2"], BASE) as any).code).toBe("TOO_MANY_PHOTOS");
    expect(validateDamagePhotos([good], BASE).ok).toBe(true);
    expect(validateDamagePhotos([good, `${BASE}/files/returns/b.png`], BASE).ok).toBe(true);
  });
  it("only accepts our own upload host / returns folder", () => {
    for (const bad of [
      "https://evil.com/api/files/returns/a.jpg", "http://api.cikka.test.evil.com/files/returns/a.jpg", `${BASE}/api/files/products/a.jpg`,
      `${BASE}/api/files/returns/../secret.jpg`, "javascript:alert(1)", "https://api.cikka.test@evil.com/files/returns/a.jpg", `${BASE}/other/returns/a.jpg`, 42, "",
    ]) {
      expect(ownReturnPhotoKey(bad as any, BASE), String(bad)).toBeNull();
      expect((validateDamagePhotos([bad], BASE) as any).code).toBe("INVALID_PHOTO_URL");
    }
    expect(ownReturnPhotoKey("/files/returns/a.jpg", BASE)).toBe("returns/a.jpg");
  });
  it("recognises damage reason ids", () => {
    expect(isDamageReason("DAMAGED") && isDamageReason("defective") && isDamageReason("DAMAGED_OR_DEFECTIVE")).toBe(true);
    expect(isDamageReason("SIZE")).toBe(false);
  });
});

describe("eligibility", () => {
  const item = (policy: string) => [{ product: { returnPolicy: policy } }];
  it("NON_RETURNABLE damaged item is claimable within 7 days, not after; normal return stays blocked", () => {
    const now = new Date();
    const ok = evaluateDamageClaimEligibility({ status: "DELIVERED", deliveredAt: new Date(now.getTime() - 6 * 86400000), items: item("NON_RETURNABLE") }, { now });
    expect(ok.ok).toBe(true);
    const late = evaluateDamageClaimEligibility({ status: "DELIVERED", deliveredAt: new Date(now.getTime() - 8 * 86400000), items: item("NON_RETURNABLE") }, { now });
    expect((late as any).code).toBe("CLAIM_WINDOW_EXPIRED");
    const normal = evaluateReturnEligibility({ status: "DELIVERED", deliveredAt: new Date(now.getTime() - 2 * 86400000), items: item("NON_RETURNABLE") }, { now });
    expect((normal as any).code).toBe("RETURN_NOT_ALLOWED");
    expect(buildItemFlags({ status: "DELIVERED", deliveredAt: new Date(now.getTime() - 2 * 86400000) }, { quantity: 1, product: { returnPolicy: "NON_RETURNABLE" } }, now).canReportDamage).toBe(true);
  });
  it("reward-locked: replacement ok, refund refused; C-Cart and replacement orders blocked", () => {
    const o = { status: "DELIVERED", deliveredAt: deliveredAt(), rewardLockedAt: new Date(), items: item("7_DAYS") } as any;
    expect(evaluateDamageClaimEligibility(o, { resolution: "REPLACEMENT" }).ok).toBe(true);
    expect((evaluateDamageClaimEligibility(o, { resolution: "REFUND" }) as any).code).toBe("REWARD_LOCKED");
    expect((evaluateDamageClaimEligibility({ ...o, rewardLockedAt: null, isPointsRedemption: true }, {}) as any).code).toBe("C_CART_NO_RETURN");
    expect((evaluateDamageClaimEligibility({ ...o, rewardLockedAt: null, isReplacement: true }, {}) as any).code).toBe("REPLACEMENT_NO_RETURN");
    expect((evaluateReturnEligibility({ ...o, rewardLockedAt: null, isReplacement: true }, {}) as any).code).toBe("REPLACEMENT_NO_RETURN");
  });
});

describe("seller SLA", () => {
  const created = new Date("2026-01-01T00:00:00Z");
  const h = (n: number) => new Date(created.getTime() + n * 3_600_000);
  it("damage claim: remind at 2h, escalate at 4h", () => {
    const r = { createdAt: created, slaDueAt: h(4), sellerReminderAt: null, escalatedAt: null };
    expect(returnSlaAction(r, h(1))).toBe("NONE");
    expect(returnSlaAction(r, h(2))).toBe("REMIND");
    expect(returnSlaAction({ ...r, sellerReminderAt: h(2) }, h(3))).toBe("NONE");
    expect(returnSlaAction({ ...r, sellerReminderAt: h(2) }, h(4))).toBe("ESCALATE");
  });
  it("normal returns keep 24h / 48h", () => {
    const r = { createdAt: created, sellerReminderAt: null, escalatedAt: null };
    expect(returnSlaAction(r, h(5))).toBe("NONE");
    expect(returnSlaAction(r, h(24))).toBe("REMIND");
    expect(returnSlaAction(r, h(48))).toBe("ESCALATE");
  });
});

const run = async (body: any) => {
  const res: any = { code: 200, body: null };
  await new Promise<void>((resolve, reject) => {
    res.status = (c: number) => { res.code = c; return res; };
    res.json = (b: any) => { res.body = b; setTimeout(resolve, 0); return res; };
    (createReturn as any)({ body, user: { id: "u1" } } as any, res, reject);
  });
  return res;
};

describe("createReturn damage claims", () => {
  beforeEach(() => m.reset());
  it("rejects missing photos / bad resolution before writing anything", async () => {
    const base = { orderId: "o1", productId: "p1", reason: "DAMAGED" };
    expect((await run({ ...base, resolution: "REFUND" })).body.code).toBe("PHOTOS_REQUIRED");
    expect((await run({ ...base, photos: ["https://evil.com/files/returns/a.jpg"], resolution: "REFUND" })).body.code).toBe("INVALID_PHOTO_URL");
    const noRes = await run({ ...base, photos: ["/files/returns/a.jpg"] });
    expect(noRes.code).toBe(400);
    expect(noRes.body.code).toBe("INVALID_RESOLUTION");
    expect(m.returnCreateData).toBeNull();
  });
  it("NON_RETURNABLE damage claim: sets 4h SLA, evidence, auto-approves via pickup booking and creates a 0-value replacement", async () => {
    const before = Date.now();
    const res = await run({ orderId: "o1", productId: "p1", reason: "DAMAGED", photos: ["/files/returns/user-u1/a.jpg"], resolution: "REPLACEMENT" });
    expect(res.code).toBe(201);
    expect(res.body.autoApproved).toBe(true);
    expect(m.bookCalls).toBe(1);
    const d = m.returnCreateData;
    expect(d.isDamageClaim).toBe(true);
    expect(d.resolution).toBe("REPLACEMENT");
    expect(d.evidencePhotos).toEqual(["/files/returns/user-u1/a.jpg"]);
    expect(d.slaDueAt.getTime() - before).toBeGreaterThanOrEqual(4 * 3_600_000 - 1000);
    expect(d.slaDueAt.getTime() - before).toBeLessThan(4 * 3_600_000 + 5000);
    expect(d.refundAmount).toBe(0);
    expect(m.orderCreateData.totalAmount).toBe(0);
    expect(m.orderCreateData.isReplacement).toBe(true);
    expect(m.orderCreateData.parentOrderId).toBe("o1");
    expect(m.orderCreateData.status).toBe("PENDING");
    expect(m.orderCreateData.cancellationDeadline).toBeNull();
    expect(m.orderCreateData.orderNumber.startsWith("REP-")).toBe(true);
    expect(m.userNotifs.some((n: any) => n.metadata?.type === "DAMAGE_CLAIM_APPROVED")).toBe(true);
  });
  it("pickup booking failure leaves the claim REQUESTED and says so honestly", async () => {
    m.pickupFails = true;
    const res = await run({ orderId: "o1", productId: "p1", reason: "DAMAGED", photos: ["/files/returns/a.jpg"], resolution: "REFUND" });
    expect(res.code).toBe(201);
    expect(res.body.autoApproved).toBe(false);
    expect(res.body.message).not.toMatch(/^Claim approved/);
    expect(m.orderCreateData).toBeNull();
    expect(m.userNotifs.some((n: any) => n.metadata?.type === "DAMAGE_CLAIM_RECEIVED")).toBe(true);
  });
  it("normal returns are unchanged: NON_RETURNABLE still refused, no SLA/photos", async () => {
    const res = await run({ orderId: "o1", productId: "p1", reason: "SIZE" });
    expect(res.code).toBe(400);
    expect(res.body.code).toBe("RETURN_NOT_ALLOWED");
    expect(m.returnCreateData).toBeNull();
  });
});

describe("replacement order", () => {
  beforeEach(() => m.reset());
  it("is total 0, linked, and decrements stock once; out of stock fails", async () => {
    const o = await createReplacementOrder("r1");
    expect(o.orderNumber).toBe("REP-order_ABC-1-1");
    expect(m.orderCreateData.items.create[0].unitPrice).toBe(0);
    expect(m.returnUpdates[0].data.replacementOrderId).toBe("rep1");
    m.reset(); m.stock = 0;
    await expect(createReplacementOrder("r1")).rejects.toThrow(/out of stock/i);
  });
});

describe("replacement orders never earn rewards", () => {
  it("excluded from referral / real-money predicates", () => {
    const o = { userId: "u1", status: "DELIVERED", orderNumber: "REP-x-1", isReplacement: true };
    expect(isRealMoneyMallOrder(o)).toBe(false);
    expect(isRealMoneyMallOrder({ ...o, isReplacement: false, orderNumber: "REP-x-1" })).toBe(false);
    expect(isRealMoneyMallOrder({ ...o, isReplacement: false, orderNumber: "order_x" })).toBe(true);
    expect((realMoneyMallOrderWhere() as any).isReplacement).toBe(false);
  });
});
