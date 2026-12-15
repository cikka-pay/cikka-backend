import { describe, expect, it } from "vitest";
import { isGenericCarrierDisplayLabel } from "../../services/shipway.service";

describe("Shipway carrier labels", () => {
  it("treats checkout display labels (incl. legacy ones on old orders) as generic, real courier names as not", () => {
    expect(isGenericCarrierDisplayLabel("Standard Delivery")).toBe(true);
    expect(isGenericCarrierDisplayLabel("36-Hr Priority Air Express")).toBe(true); // legacy label on old orders
    expect(isGenericCarrierDisplayLabel("")).toBe(true);
    expect(isGenericCarrierDisplayLabel(null)).toBe(true);

    expect(isGenericCarrierDisplayLabel("Bluedart Express")).toBe(false);
    expect(isGenericCarrierDisplayLabel("Ekart Logistics")).toBe(false);
  });
});
