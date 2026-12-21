import { describe, it, expect, vi, beforeEach } from "vitest";
import { prisma } from "../../config/prisma";
import { config } from "../../config/env";
import { shipwayService } from "../../services/shipway.service";
import * as shipwayController from "../../controllers/shipway.controller";
import { pollShipwayStatuses } from "../../services/shipwayPoller.service";

describe("Shipway polling fallback", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    (config as any).shipwayMockMode = false;
    (config as any).shipwayUsername = "u";
    (config as any).shipwayLicenseKey = "k";
  });

  it("feeds the courier's status through the webhook processor for open shipments", async () => {
    vi.spyOn(prisma.order, "findMany").mockResolvedValue([{ orderNumber: "ORD1", trackingNumber: "AWB1", courier: "Delhivery" }] as any);
    vi.spyOn(prisma.return, "findMany").mockResolvedValue([] as any);
    vi.spyOn(shipwayService, "trackShipmentByAwb").mockResolvedValue({
      status: "success",
      tracking_details: { shipment_status: "DEL", shipment_details: [{ courier_name: "Delhivery" }] },
    } as any);
    const apply = vi.spyOn(shipwayController, "processShipwayFeedItem").mockResolvedValue(undefined);

    const r = await pollShipwayStatuses();
    expect(r).toMatchObject({ checked: 1, applied: 1, failed: 0 });
    expect(apply).toHaveBeenCalledWith(expect.objectContaining({ order_id: "ORD1", current_status: "DEL", awbno: "AWB1" }));
  });

  it("does nothing when Shipway has no status, and does not call the processor", async () => {
    vi.spyOn(prisma.order, "findMany").mockResolvedValue([{ orderNumber: "ORD2", trackingNumber: "AWB2", courier: null }] as any);
    vi.spyOn(prisma.return, "findMany").mockResolvedValue([] as any);
    vi.spyOn(shipwayService, "trackShipmentByAwb").mockResolvedValue({ status: "error" } as any);
    const apply = vi.spyOn(shipwayController, "processShipwayFeedItem").mockResolvedValue(undefined);
    const r = await pollShipwayStatuses();
    expect(r.skipped).toBe(1);
    expect(apply).not.toHaveBeenCalled();
  });

  it("is disabled in mock mode or without credentials", async () => {
    (config as any).shipwayMockMode = true;
    const find = vi.spyOn(prisma.order, "findMany");
    expect((await pollShipwayStatuses()).checked).toBe(0);
    expect(find).not.toHaveBeenCalled();
  });
});
