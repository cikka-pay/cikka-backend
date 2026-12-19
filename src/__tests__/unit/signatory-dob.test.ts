import { describe, it, expect } from "vitest";
import { updateStep3Schema } from "../../validations/onboarding.validation";

const yearsAgo = (y: number, dayOffset = 0) => {
  const d = new Date();
  d.setUTCFullYear(d.getUTCFullYear() - y);
  d.setUTCDate(d.getUTCDate() + dayOffset);
  return d.toISOString().slice(0, 10);
};

describe("step 3 signatoryDob validation", () => {
  it("accepts an adult DOB and passes other fields through", () => {
    const r = updateStep3Schema.parse({ signatoryDob: "1990-05-15", signatoryName: "A" });
    expect(r.signatoryDob).toBe("1990-05-15");
    expect((r as any).signatoryName).toBe("A");
  });
  it("accepts exactly 18 today, rejects 18 tomorrow", () => {
    expect(updateStep3Schema.safeParse({ signatoryDob: yearsAgo(18) }).success).toBe(true);
    expect(updateStep3Schema.safeParse({ signatoryDob: yearsAgo(18, 1) }).success).toBe(false);
  });
  it.each(["2999-01-01", "1990-02-31", "15/05/1990", "abc"])("rejects %s", (v) => {
    expect(updateStep3Schema.safeParse({ signatoryDob: v }).success).toBe(false);
  });
});
