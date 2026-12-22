import { describe, it, expect, vi, beforeEach } from "vitest";

const h = vi.hoisted(() => ({
  findMany: vi.fn(),
  update: vi.fn(),
  notif: vi.fn(),
  direct: vi.fn(),
  cfg: { ccartPayoutMode: "DIRECT_TRANSFER", ccartPayoutMaxAttempts: 3, ccartPayoutBackoffMinutes: 10, ccartRouteFeePercent: 0.25 } as any,
}));

vi.mock("../../config/prisma", () => ({
  prisma: { settlement: { findMany: h.findMany, update: h.update }, notification: { create: h.notif } },
}));
vi.mock("../../config/env", () => ({ config: h.cfg }));
vi.mock("../../services/razorpayRoute.service", () => ({ razorpayRouteService: { createDirectTransfer: h.direct }, usableLinkedAccountId: (id?: string | null) => (id || "").trim() || undefined }));

import {
  resolvePayoutOutcome, buildCostLedger, attemptCcartTransfer, retryPendingCcartPayouts, applyRetryOutcome, summarizeCostRows, ccartReferenceKey,
} from "../../services/ccartPayout.service";

beforeEach(() => {
  vi.clearAllMocks();
  h.cfg.ccartPayoutMode = "DIRECT_TRANSFER";
  h.notif.mockResolvedValue({});
});

describe("status honesty", () => {
  it("maps outcomes without ever faking SETTLED", () => {
    expect(resolvePayoutOutcome({ attempted: false }).transferStatus).toBe("PENDING_TRANSFER");
    expect(resolvePayoutOutcome({ attempted: true, thrown: "boom" })).toMatchObject({ transferStatus: "FAILED", error: "boom" });
    expect(resolvePayoutOutcome({ attempted: true, result: { success: false, error: "x" } }).transferStatus).toBe("FAILED");
    expect(resolvePayoutOutcome({ attempted: true, result: { success: true } }).transferStatus).toBe("FAILED"); // no id
    expect(resolvePayoutOutcome({ attempted: true, result: { success: true, transferId: "trf_1", onHold: true } }).transferStatus).toBe("ON_HOLD");
    expect(resolvePayoutOutcome({ attempted: true, result: { success: true, transferId: "trf_1", onHold: false } }).transferStatus).toBe("SETTLED");
  });

  it("MANUAL mode and missing account never call Razorpay", async () => {
    h.cfg.ccartPayoutMode = "MANUAL";
    expect((await attemptCcartTransfer({ orderNumber: "O1", rzpAccountId: "acc_1", netPayable: 100 })).transferStatus).toBe("PENDING_TRANSFER");
    h.cfg.ccartPayoutMode = "DIRECT_TRANSFER";
    expect((await attemptCcartTransfer({ orderNumber: "O1", rzpAccountId: null, netPayable: 100 })).transferStatus).toBe("PENDING_TRANSFER");
    expect(h.direct).not.toHaveBeenCalled();
  });

  it("a throwing transfer becomes FAILED with the error", async () => {
    h.direct.mockRejectedValue(new Error("no balance"));
    expect(await attemptCcartTransfer({ orderNumber: "O1", rzpAccountId: "acc_1", netPayable: 100 })).toMatchObject({ transferStatus: "FAILED", error: "no balance" });
  });

  it("passes the reference key and hold-until-delivery", async () => {
    h.direct.mockResolvedValue({ success: true, transferId: "trf_9", onHold: true });
    const r = await attemptCcartTransfer({ orderNumber: "O2", rzpAccountId: "acc_1", netPayable: 50.5 });
    expect(r).toMatchObject({ transferStatus: "ON_HOLD", transferId: "trf_9" });
    expect(h.direct).toHaveBeenCalledWith(expect.objectContaining({ referenceKey: ccartReferenceKey("O2"), amountInPaise: 5050, holdUntilDelivered: true }));
  });
});

describe("retry job", () => {
  const row = (over: any = {}) => ({
    id: "s1", orderNumber: "O1", sellerId: "sel", netPayable: 200, holdUntil: null, razorpayTransferId: null,
    ledgerBreakdown: { redemptionId: "R1" }, seller: { razorpayAccountId: "acc_1" }, ...over,
  });

  it("queries only rows without a transfer id and pays them once", async () => {
    h.findMany.mockResolvedValue([row()]);
    h.direct.mockResolvedValue({ success: true, transferId: "trf_1", onHold: true });
    const sum = await retryPendingCcartPayouts();
    expect(h.findMany.mock.calls[0][0].where).toMatchObject({ razorpayTransferId: null });
    expect(sum.paid).toBe(1);
    expect(h.update.mock.calls[0][0].data).toMatchObject({ transferStatus: "ON_HOLD", razorpayTransferId: "trf_1" });
  });

  it("elapsed hold pays out immediately (SETTLED/PAID)", async () => {
    h.findMany.mockResolvedValue([row({ holdUntil: new Date(Date.now() - 1000) })]);
    h.direct.mockResolvedValue({ success: true, transferId: "trf_2", onHold: false });
    await retryPendingCcartPayouts();
    expect(h.update.mock.calls[0][0].data).toMatchObject({ transferStatus: "SETTLED", status: "PAID" });
  });

  it("respects backoff and exhausted rows", async () => {
    h.findMany.mockResolvedValue([
      row({ ledgerBreakdown: { payout: { attempts: 1, nextAttemptAt: new Date(Date.now() + 3600000).toISOString() } } }),
      row({ id: "s2", ledgerBreakdown: { payout: { attempts: 3, exhausted: true } } }),
    ]);
    const sum = await retryPendingCcartPayouts();
    expect(sum.skipped).toBe(2);
    expect(h.direct).not.toHaveBeenCalled();
  });

  it("alerts and marks exhausted after max attempts", async () => {
    h.findMany.mockResolvedValue([row({ ledgerBreakdown: { payout: { attempts: 2 } } })]);
    h.direct.mockResolvedValue({ success: false, error: "insufficient balance" });
    const sum = await retryPendingCcartPayouts();
    expect(sum.exhausted).toBe(1);
    expect(h.update.mock.calls[0][0].data.ledgerBreakdown.payout).toMatchObject({ attempts: 3, exhausted: true, lastError: "insufficient balance" });
    expect(h.notif).toHaveBeenCalled();
  });

  it("MANUAL mode never transfers", async () => {
    h.cfg.ccartPayoutMode = "MANUAL";
    h.findMany.mockResolvedValue([row()]);
    await retryPendingCcartPayouts();
    expect(h.direct).not.toHaveBeenCalled();
    expect(h.update).not.toHaveBeenCalled();
  });

  it("applyRetryOutcome schedules backoff", () => {
    const now = new Date("2026-01-01T00:00:00Z");
    const r = applyRetryOutcome({ attempts: 1 }, { transferStatus: "FAILED", error: "e" }, now);
    expect(r.exhausted).toBe(false);
    expect(new Date(r.payout.nextAttemptAt!).getTime() - now.getTime()).toBe(20 * 60000); // 10 * 2^1
  });
});

describe("cost ledger maths", () => {
  it("netCostToCikka = payout + shipping + fee + tax (+ est. route fee) - 11.79", () => {
    const l = buildCostLedger({ sellerPayout: 1000, shippingCostEstimate: 60, pointsBurned: 6000, customerFeePaid: 11.79, razorpayFee: 0.24, razorpayTax: 0.04 });
    expect(l.routeFeeEstimate).toBe(2.5);
    expect(l.routeFeeTaxEstimate).toBe(0.45);
    expect(l.customerFeeBase).toBe(9.99);
    expect(l.customerFeeGst).toBe(1.8);
    expect(l.couponOutflow).toBe(1000); // 6000 pts / 6
    expect(l.netCostToCikka).toBe(1051.44); // 1000+60+0.24+0.04+2.5+0.45-11.79
  });

  it("missing Razorpay fee data is null but counted as 0; second seller carries no fee", () => {
    const l = buildCostLedger({ sellerPayout: 100, shippingCostEstimate: 40, pointsBurned: 600, customerFeePaid: 0 });
    expect(l.razorpayFee).toBeNull();
    expect(l.netCostToCikka).toBe(140.3);
  });

  it("totals rows", () => {
    const t = summarizeCostRows([{ costLedger: { sellerPayout: 10, netCostToCikka: 5 } }, { costLedger: null }, { costLedger: { sellerPayout: 2.5, netCostToCikka: 1 } }]);
    expect(t).toMatchObject({ count: 3, sellerPayout: 12.5, netCostToCikka: 6 });
  });
});
