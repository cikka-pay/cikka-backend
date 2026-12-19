import { describe, it, expect, vi } from "vitest";
import { resolvePackAwb } from "../../services/packBooking.service";
import { aggregateLogisticsStats } from "../../services/logisticsStats.service";

describe("resolvePackAwb", () => {
  it("success with AWB packs", async () => {
    const r = await resolvePackAwb(null, async () => ({ status: "success", awb_number: "AWB1", carrier_name: "Delhivery" }));
    expect(r).toMatchObject({ ok: true, reused: false, awb: "AWB1" });
  });
  it("success without AWB fails (order must stay unchanged)", async () => {
    const r = await resolvePackAwb(null, async () => ({ status: "success", label_url: "https://x/l" }));
    expect(r).toMatchObject({ ok: false, code: "AWB_NOT_GENERATED" });
  });
  it("reuses an existing AWB without booking again", async () => {
    const push = vi.fn();
    const r = await resolvePackAwb("EXIST1", push);
    expect(r).toMatchObject({ ok: true, reused: true, awb: "EXIST1" });
    expect(push).not.toHaveBeenCalled();
  });
  it("surfaces Shipway failure", async () => {
    const r = await resolvePackAwb(null, async () => ({ status: "failed", message: "no wallet" }));
    expect(r).toMatchObject({ ok: false, code: "SHIPWAY_FAILED" });
  });
});

describe("aggregateLogisticsStats", () => {
  it("handles empty", () => {
    const s = aggregateLogisticsStats([]);
    expect(s.shipmentsBooked).toBe(0);
    expect(s.rtoRatePct).toBeNull();
    expect(s.couriers).toEqual([]);
  });
  it("counts statuses, RTO rate and courier split", () => {
    const s = aggregateLogisticsStats([
      { status: "DELIVERED", courier: "Delhivery" },
      { status: "DELIVERED", courier: "Delhivery" },
      { status: "SHIPPED", courier: "Bluedart" },
      { status: "RETURNED", courier: "Delhivery" },
      { status: "PACKED", courier: null },
    ]);
    expect(s).toMatchObject({ shipmentsBooked: 5, delivered: 2, inTransit: 1, rto: 1, packedAwaitingPickup: 1, rtoRatePct: 25 });
    expect(s.couriers[0]).toEqual({ courier: "Delhivery", shipments: 3, sharePct: 60 });
  });
});
