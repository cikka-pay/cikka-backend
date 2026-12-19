import { describe, it, expect } from "vitest";
import { parseHubbleValidTill, isVoucherExpired } from "../../utils/voucherExpiry";

describe("Hubble voucher expiry", () => {
  it("parses ISO date-only as end of day IST", () => {
    expect(parseHubbleValidTill("2027-12-19")!.toISOString()).toBe("2027-12-19T18:29:59.000Z");
  });
  it("parses DD-MM-YYYY and DD/MM/YYYY", () => {
    expect(parseHubbleValidTill("19-12-2027")!.toISOString()).toBe("2027-12-19T18:29:59.000Z");
    expect(parseHubbleValidTill("19/12/2027")!.toISOString()).toBe("2027-12-19T18:29:59.000Z");
  });
  it("keeps a full ISO timestamp and epoch seconds", () => {
    expect(parseHubbleValidTill("2027-12-19T10:00:00.000Z")!.toISOString()).toBe("2027-12-19T10:00:00.000Z");
    expect(parseHubbleValidTill(1829000000)!.getTime()).toBe(1829000000 * 1000);
  });
  it("returns null for no usable date", () => {
    for (const x of [null, undefined, "", "Never Expires", "N/A", "garbage", "31-13-2027"]) expect(parseHubbleValidTill(x as any)).toBeNull();
  });
  it("isVoucherExpired: null never expires, past date expired", () => {
    const now = new Date("2027-01-01T00:00:00Z");
    expect(isVoucherExpired(null, now)).toBe(false);
    expect(isVoucherExpired(new Date("2026-12-31T00:00:00Z"), now)).toBe(true);
    expect(isVoucherExpired(new Date("2027-02-01T00:00:00Z"), now)).toBe(false);
  });
});
