/**
 * PAN onboarding gate — QA matrix from PAN_VERIFICATION_AND_REWARDS_FLOW.md §8 (+ DOB 21+ rule).
 */
import { describe, it, expect } from "vitest";
import { ageInYears, checkPanForm, hashPan, maskPan, parseDob } from "../../utils/panValidation";

const NOW = new Date(Date.UTC(2026, 11, 11)); // 11 Dec 2026
// Spec QA uses XYZPC4821M as the happy path, but XYZ is on the spec's own soft-flag list,
// so a neutral prefix is used here; XYZ is covered by the soft-flag test below.
const base = { firstName: "Sujal", lastName: "Choubisa", dob: "15/08/1998", pan: "KLMPC4821M" };
const run = (over: Partial<typeof base>) => checkPanForm({ ...base, ...over }, NOW);

describe("PAN matrix", () => {
  it("happy path passes with no risk flag", () => {
    const r = run({});
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.riskFlag).toBe(false);
      expect(r.value.pan).toBe("KLMPC4821M");
    }
  });

  it("normalises case and whitespace", () => {
    const r = run({ firstName: "  sujal ", lastName: " choubisa ", pan: " klmpc4821m " });
    expect(r.ok).toBe(true);
  });

  it("rejects entity (company) PAN as not individual", () => {
    const r = run({ pan: "XYZCC4821M" });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.errorCode).toBe("PAN_NOT_INDIVIDUAL");
  });

  it.each(["XYZHC4821M", "XYZFC4821M", "XYZTC4821M"])("rejects non-individual %s", (pan) => {
    const r = run({ pan });
    if (!r.ok) expect(r.errorCode).toBe("PAN_NOT_INDIVIDUAL");
    else throw new Error("should fail");
  });

  it("rejects garbage format", () => {
    for (const pan of ["", "ABC", "12345ABCDE", "XYZQC4821M", "XYZPC48211"]) {
      const r = run({ pan });
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.errorCode).toBe("PAN_INVALID_FORMAT");
    }
  });

  it("rejects surname initial mismatch", () => {
    const r = run({ pan: "XYZPK4821M" });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.errorCode).toBe("PAN_SURNAME_MISMATCH");
  });

  it("rejects 0000 sequence", () => {
    const r = run({ pan: "XYZPC0000M" });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.errorCode).toBe("PAN_INVALID_SEQUENCE");
  });

  it("spec QA PAN XYZPC4821M passes but is soft-flagged (XYZ prefix)", () => {
    const r = run({ pan: "XYZPC4821M" });
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.riskReasons).toEqual(["SUSPICIOUS_PREFIX_XYZ"]);
  });

  it("soft-flags suspicious prefix + digits but still passes", () => {
    const r = run({ pan: "AAAPC1234M" });
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.riskFlag).toBe(true);
      expect(r.riskReasons).toEqual(["SUSPICIOUS_PREFIX_AAA", "SUSPICIOUS_DIGITS_1234"]);
    }
  });

  it("requires both names", () => {
    expect(run({ firstName: "" }).ok).toBe(false);
    expect(run({ lastName: "  " }).ok).toBe(false);
    const r = run({ lastName: "1Choubisa" });
    if (!r.ok) expect(r.errorCode).toBe("NAME_REQUIRED");
  });
});

describe("DOB rule (DD/MM/YYYY, 18+)", () => {
  it("parses only real dates", () => {
    expect(parseDob("31/02/1999")).toBeNull();
    expect(parseDob("1999-02-01")).toBeNull();
    expect(parseDob("29/02/2000")?.toISOString()).toBe("2000-02-29T00:00:00.000Z");
  });

  it("rejects invalid DOB", () => {
    const r = run({ dob: "45/13/1990" });
    if (!r.ok) expect(r.errorCode).toBe("DOB_INVALID");
    else throw new Error("should fail");
  });

  it("rejects a future DOB", () => {
    const r = run({ dob: "01/01/2030" });
    if (!r.ok) expect(r.errorCode).toBe("DOB_INVALID");
    else throw new Error("should fail");
  });

  it("rejects someone one day short of 18", () => {
    const r = run({ dob: "12/12/2008" }); // turns 18 on 12 Dec 2026
    if (!r.ok) expect(r.errorCode).toBe("DOB_UNDERAGE");
    else throw new Error("should fail");
  });

  it("accepts someone who turned 18 today (no fixed birth-year cap)", () => {
    expect(ageInYears(new Date(Date.UTC(2008, 11, 11)), NOW)).toBe(18);
    expect(run({ dob: "11/12/2008" }).ok).toBe(true);
  });
});

describe("hash + mask", () => {
  it("hash is deterministic per pepper and hides the PAN", () => {
    const a = hashPan("XYZPC4821M", "pepper-1");
    expect(a).toBe(hashPan("XYZPC4821M", "pepper-1"));
    expect(a).not.toBe(hashPan("XYZPC4821M", "pepper-2"));
    expect(a).not.toContain("XYZPC");
  });

  it("masks the PAN", () => {
    expect(maskPan("XYZPC4821M")).toBe("XYZXX48XXM");
  });
});
