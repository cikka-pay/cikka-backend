import { describe, it, expect } from "vitest";
import { normalizeBillAmounts } from "../../services/billpaySession.service";

describe("Setu bill amount normalisation (paise -> rupees)", () => {
  it("converts an integer billAmount in paise", () => {
    expect(normalizeBillAmounts({ billAmount: "120885" }).billAmount).toBe("1208.85");
    expect(normalizeBillAmounts({ billAmount: 2659876 }).billAmount).toBe("26598.76");
  });
  it("keeps an amount that already has a decimal point", () => {
    expect(normalizeBillAmounts({ billAmount: "1208.85" }).billAmount).toBe("1208.85");
    expect(normalizeBillAmounts({ billAmount: "₹1,208.85" }).billAmount).toBe("1208.85");
  });
  it("zero stays zero", () => {
    expect(normalizeBillAmounts({ billAmount: "0" }).billAmount).toBe("0");
    expect(normalizeBillAmounts({}).billAmount).toBe("0.00");
  });
  it("minDue in paise (integer larger than total) is converted", () => {
    const r = normalizeBillAmounts({ billAmount: "120885", minDue: "6045000" });
    expect(r.billAmount).toBe("1208.85");
    // 6045000 > 1208.85 so treated as paise -> 60450.00 (caller caps/validates separately)
    expect(r.minDue).toBe("60450.00");
  });
  it("minDue from the 'minimum' additionalInfo entry is rupees", () => {
    const r = normalizeBillAmounts({ billAmount: "120885", additionalInfo: [{ name: "Minimum Amount Due", value: "100" }] });
    expect(r.minDue).toBe("100");
  });
});
