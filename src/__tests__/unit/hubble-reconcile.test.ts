import { describe, it, expect, vi, beforeEach } from "vitest";

const h = vi.hoisted(() => ({
  getOrderById: vi.fn(),
  getBrandById: vi.fn(async () => ({ data: { title: "Brand", category: ["FOOD"], logoUrl: null, cardType: "CARD_AND_PIN_NO_SECURED" } })),
  creditPoints: vi.fn(async () => ({})),
  voucherFind: vi.fn(async () => null),
  voucherCreate: vi.fn(async () => ({ id: "v1" })),
  orderUpdateMany: vi.fn(async () => ({ count: 1 })),
  orderFindMany: vi.fn(async () => [] as any[]),
}));
vi.mock("../../services/hubble-rest.service", () => ({ HubbleRestClient: { getOrderById: h.getOrderById, getBrandById: h.getBrandById } }));
vi.mock("../../services/wallet.service", () => ({ walletService: { creditPoints: h.creditPoints } }));
vi.mock("../../services/notificationTriggers.service", () => ({ notifyVoucherRedeemed: vi.fn(async () => {}) }));
vi.mock("../../config/prisma", () => ({
  prisma: {
    userVoucher: { findFirst: h.voucherFind, create: h.voucherCreate },
    hubbleOrder: { updateMany: h.orderUpdateMany, findMany: h.orderFindMany },
  },
}));

import { reconcileHubbleOrder, reconcilePendingHubbleOrders } from "../../services/hubbleReconcile.service";

const now = new Date("2026-12-23T10:00:00Z");
const order = (o: any = {}) => ({
  orderReference: "hubble_ord_1", userId: "u1", productId: "p1", denomination: 500, points: 3000,
  hubbleOrderId: "h-1", createdAt: new Date(now.getTime() - 3600_000), ...o,
});
beforeEach(() => vi.clearAllMocks());

describe("hubble reconcile", () => {
  it("SUCCESS saves the vouchers and marks the order PLACED", async () => {
    h.getOrderById.mockResolvedValue({ id: "h-1", status: "SUCCESS", vouchers: [{ id: "x", cardNumber: "1234", amount: 500 }] });
    expect(await reconcileHubbleOrder(order(), now)).toBe("PLACED");
    expect(h.voucherCreate).toHaveBeenCalledTimes(1);
    expect(h.orderUpdateMany.mock.calls[0][0].data.status).toBe("PLACED");
    expect(h.creditPoints).not.toHaveBeenCalled();
  });
  it("FAILED / CANCELLED refunds the points once with the shared idempotency key", async () => {
    h.getOrderById.mockResolvedValue({ id: "h-1", status: "FAILED", vouchers: [], failureReason: "out of stock" });
    expect(await reconcileHubbleOrder(order(), now)).toBe("REFUNDED");
    expect(h.creditPoints).toHaveBeenCalledWith("u1", 3000, expect.anything(), expect.objectContaining({ idempotencyKey: "HUBBLE_ORDER_ROLLBACK:hubble_ord_1" }));
    expect(h.orderUpdateMany.mock.calls[0][0].data.status).toBe("FAILED_REFUNDED");
  });
  it("still PROCESSING changes nothing", async () => {
    h.getOrderById.mockResolvedValue({ id: "h-1", status: "PROCESSING", vouchers: [] });
    expect(await reconcileHubbleOrder(order(), now)).toBe("STILL_PROCESSING");
    expect(h.creditPoints).not.toHaveBeenCalled();
    expect(h.orderUpdateMany).not.toHaveBeenCalled();
  });
  it("never refunds without a Hubble order id", async () => {
    expect(await reconcileHubbleOrder(order({ hubbleOrderId: null }), now)).toBe("NO_PARTNER_ID");
    expect(h.getOrderById).not.toHaveBeenCalled();
    expect(h.creditPoints).not.toHaveBeenCalled();
  });
  it("a Hubble lookup error changes nothing", async () => {
    h.getOrderById.mockRejectedValue(new Error("network"));
    expect(await reconcileHubbleOrder(order(), now)).toBe("ERROR");
    expect(h.creditPoints).not.toHaveBeenCalled();
  });
  it("the sweep summarises placed and refunded orders", async () => {
    h.orderFindMany.mockResolvedValue([order(), order({ orderReference: "r2", hubbleOrderId: "h-2" })]);
    h.getOrderById.mockResolvedValueOnce({ status: "SUCCESS", vouchers: [{ id: "x", amount: 500 }] }).mockResolvedValueOnce({ status: "REVERSED", vouchers: [] });
    expect(await reconcilePendingHubbleOrders(now)).toEqual({ checked: 2, placed: 1, refunded: 1 });
  });
});
