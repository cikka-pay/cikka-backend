import { describe, it, expect, vi, beforeEach } from "vitest";
import { config } from "../../config/env";
import { resolveCardSaveInput } from "../../controllers/cards.controller";
import { verifyPanService } from "../../services/instantpay.service";
import { instantpayClient } from "../../external";

describe("resolveCardSaveInput", () => {
  it.each([true, false])("isProduction=%s: rejects missing bankName or last4, never invents data", (prod) => {
    expect(resolveCardSaveInput({ last4: "1234" }, prod).ok).toBe(false);
    expect(resolveCardSaveInput({ bankName: "ICICI Bank" }, prod).ok).toBe(false);
    expect(resolveCardSaveInput({ bankName: "ICICI Bank", last4: "12" }, prod).ok).toBe(false);
    const r = resolveCardSaveInput({ bankName: "ICICI Bank", last4: "1234" }, prod);
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.value.expiryMonth).toBeUndefined();
      expect(r.value.expiryYear).toBeUndefined();
      expect(r.value.cardNetwork).toBe("Unknown");
      expect(r.value.bankName).toBe("ICICI Bank");
    }
  });
});

describe("AAAAA1111A PAN bypass", () => {
  beforeEach(() => vi.restoreAllMocks());
  it("applies only outside production", async () => {
    const spy = vi.spyOn(instantpayClient, "verifyPan").mockResolvedValue({ valid: false, pan: "AAAAA1111A", status: "INVALID", rawResponse: {} } as any);
    const env = config as { isProduction: boolean };
    const orig = env.isProduction;
    try {
      env.isProduction = false;
      expect((await verifyPanService({ pan: "AAAAA1111A" })).valid).toBe(true);
      expect(spy).not.toHaveBeenCalled();
      env.isProduction = true;
      await verifyPanService({ pan: "AAAAA1111A" }).catch(() => undefined);
      expect(spy).toHaveBeenCalled();
    } finally {
      env.isProduction = orig;
    }
  });
});
