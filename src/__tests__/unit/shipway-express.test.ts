import { describe, expect, it, vi, beforeEach } from "vitest";
import {
  isGenericCarrierDisplayLabel,
  resolveOrderExpressMode,
  shipwayService,
} from "../../services/shipway.service";

describe("Shipway Express Delivery Helpers & Carrier Selection", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it("identifies generic UI display labels vs real courier names", () => {
    expect(isGenericCarrierDisplayLabel("36-Hr Priority Air Express")).toBe(true);
    expect(isGenericCarrierDisplayLabel("Standard Express Delivery")).toBe(true);
    expect(isGenericCarrierDisplayLabel("Standard Delivery")).toBe(true);
    expect(isGenericCarrierDisplayLabel("Express Delivery")).toBe(true);
    expect(isGenericCarrierDisplayLabel("")).toBe(true);
    expect(isGenericCarrierDisplayLabel(null)).toBe(true);

    expect(isGenericCarrierDisplayLabel("Delhivery Express Air (24-48h)")).toBe(false);
    expect(isGenericCarrierDisplayLabel("Bluedart Express")).toBe(false);
    expect(isGenericCarrierDisplayLabel("Ekart Logistics")).toBe(false);
  });

  it("detects express orders from Settlement ledgerBreakdown even when courier is a real carrier name", () => {
    expect(
      resolveOrderExpressMode({
        courier: "Bluedart Air",
        settlements: [{ ledgerBreakdown: { isExpress: true, expressDeliveryFee: 50 } }],
      })
    ).toBe(true);

    expect(
      resolveOrderExpressMode({
        courier: "36-Hr Priority Air Express",
        settlements: [],
      })
    ).toBe(true);

    expect(
      resolveOrderExpressMode({
        courier: "Standard Express Delivery",
        settlements: [{ ledgerBreakdown: { isExpress: false, expressDeliveryFee: 0 } }],
      })
    ).toBe(false);
  });

  it("selects a 1-2 day carrier in express_24_48h mode instead of cheapest 4-day surface", async () => {
    vi.spyOn(shipwayService, "getCarrierRates").mockResolvedValue({
      status: "success",
      rate_card: [
        { carrier_id: 10, courier_name: "Delhivery Surface", delivery_charge: 30, rto_charge: 28, estimated_days: 4 },
        { carrier_id: 20, courier_name: "Bluedart Air", delivery_charge: 65, rto_charge: 55, estimated_days: 1 },
        { carrier_id: 30, courier_name: "Delhivery Air", delivery_charge: 55, rto_charge: 48, estimated_days: 2 },
      ],
    });

    const expressPick = await shipwayService.selectOptimalCarrier("122008", "400001", "prepaid", 0.5, "express_24_48h");
    expect(expressPick).not.toBeNull();
    expect(expressPick!.carrier_id).toBe(20);
    expect(expressPick!.courier_name).toBe("Bluedart Air");
    expect(expressPick!.estimated_days).toBe(1);

    const standardPick = await shipwayService.selectOptimalCarrier("122008", "400001", "prepaid", 0.5, "standard");
    expect(standardPick).not.toBeNull();
    expect(standardPick!.carrier_id).toBe(10);
    expect(standardPick!.courier_name).toBe("Delhivery Surface");
  });
});
