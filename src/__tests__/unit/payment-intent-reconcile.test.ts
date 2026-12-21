import { describe, it, expect } from "vitest";
import { decideReconcile, ORPHAN_AFTER_MINUTES } from "../../services/paymentIntent.service";

const base = { ageMinutes: 60, fulfilled: false, paymentId: "pay_1", paid: true, captured: true, failedOnly: false };

describe("decideReconcile", () => {
  it("marks fulfilled when an order exists, whatever the age", () => {
    expect(decideReconcile({ ...base, fulfilled: true, ageMinutes: 1 })).toEqual({ action: "MARK_FULFILLED" });
  });
  it("never touches an intent younger than the grace period", () => {
    expect(decideReconcile({ ...base, ageMinutes: ORPHAN_AFTER_MINUTES - 1 })).toEqual({ action: "SKIP_YOUNG" });
  });
  it("refunds a captured payment with no order", () => {
    expect(decideReconcile(base)).toEqual({ action: "REFUND", paymentId: "pay_1" });
  });
  it("does not refund an authorized-only payment", () => {
    expect(decideReconcile({ ...base, captured: false })).toEqual({ action: "WAIT" });
  });
  it("does not refund without a payment id", () => {
    expect(decideReconcile({ ...base, paymentId: null })).toEqual({ action: "WAIT" });
  });
  it("marks an intent whose payments all failed", () => {
    expect(decideReconcile({ ...base, paid: false, captured: false, paymentId: null, failedOnly: true })).toEqual({ action: "MARK_FAILED" });
  });
  it("keeps waiting while nothing was paid yet", () => {
    expect(decideReconcile({ ...base, paid: false, captured: false, paymentId: null })).toEqual({ action: "WAIT" });
  });
  it("gives up after 72 hours with no payment", () => {
    expect(decideReconcile({ ...base, paid: false, captured: false, paymentId: null, ageMinutes: 72 * 60 + 1 })).toEqual({ action: "MARK_FAILED" });
  });
});
