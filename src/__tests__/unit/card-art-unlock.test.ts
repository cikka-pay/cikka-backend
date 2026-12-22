import { describe, it, expect } from "vitest";
import { issueTicket, verifyTicket, allowedArtIdsFor } from "../../services/cardArtUnlock.service";

describe("card art unlock ticket", () => {
  it("round-trips for the same user", () => {
    const t = issueTicket("u1", "1234", "hdfc", "VISA");
    expect(verifyTicket(t, "u1")).toEqual({ last4: "1234", bankId: "hdfc", network: "VISA" });
  });
  it("rejects another user, tampering and junk", () => {
    const t = issueTicket("u1", "1234", "hdfc", "VISA");
    expect(verifyTicket(t, "u2")).toBeNull();
    expect(verifyTicket(t.slice(0, -2) + "xx", "u1")).toBeNull();
    expect(verifyTicket("abc", "u1")).toBeNull();
    expect(verifyTicket(undefined, "u1")).toBeNull();
  });
  it("allows only the bank's own art", () => {
    const ids = allowedArtIdsFor("hdfc");
    expect(ids.length).toBeGreaterThan(0);
    expect(ids.every((i) => i.startsWith("hdfc_"))).toBe(true);
  });
});
