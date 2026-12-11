import { describe, expect, it } from "vitest";
import { batchWindowAt, istDateOf, parseBatchId, windowsForDate } from "../../kyc/batch";
import { base32Encode, totpAt, verifyTotp } from "../../kyc/totp";
import { buildCsv, csvCell, detectColumns, mapTracesStatus, parseCsv } from "../../kyc/tracesCsv";

// IST = UTC+05:30
const ist = (s: string) => new Date(`${s}+05:30`);

describe("IST batches", () => {
  it.each([
    ["2026-12-11T06:00:00", 1],
    ["2026-12-11T11:59:59", 1],
    ["2026-12-11T12:00:00", 2],
    ["2026-12-11T17:59:59", 2],
    ["2026-12-11T18:00:00", 3],
    ["2026-12-11T23:59:59", 3],
    ["2026-12-11T00:00:00", 4],
    ["2026-12-11T05:59:59", 4],
  ])("%s → slot %i", (t, slot) => {
    const w = batchWindowAt(ist(t));
    expect(w.slot).toBe(slot);
    expect(w.date).toBe("2026-12-11");
    expect(parseBatchId(w.id)).toEqual({ date: "2026-12-11", slot });
  });

  it("uses the IST date, not UTC", () => {
    expect(istDateOf(new Date("2026-12-10T19:00:00Z"))).toBe("2026-12-11"); // 00:30 IST
  });

  it("returns four contiguous windows per day", () => {
    const ws = windowsForDate("2026-12-11");
    expect(ws).toHaveLength(4);
    for (let i = 1; i < 4; i++) expect(ws[i].windowStart.getTime()).toBe(ws[i - 1].windowEnd.getTime() + 1);
  });

  it("rejects bad batch ids", () => {
    expect(parseBatchId("2026-12-11-B5")).toBeNull();
    expect(parseBatchId("nope")).toBeNull();
  });
});

describe("TOTP (RFC 6238 SHA-1 vectors)", () => {
  const secret = base32Encode(Buffer.from("12345678901234567890"));
  it.each([
    [59, "287082"],
    [1111111109, "081804"],
    [1234567890, "005924"],
    [2000000000, "279037"],
  ])("t=%i", (t, code) => {
    expect(totpAt(secret, Math.floor(t / 30))).toBe(code);
  });
  it("accepts ±1 step and returns the counter", () => {
    const now = 1234567890 * 1000;
    expect(verifyTotp(secret, totpAt(secret, Math.floor(now / 30000) - 1), now)).toBe(Math.floor(now / 30000) - 1);
    expect(verifyTotp(secret, "000000", now)).toBeNull();
  });
});

describe("CSV", () => {
  it("parses quotes, escaped quotes, CRLF and BOM", () => {
    expect(parseCsv('﻿a,b\r\n"x, y","he said ""hi"""\n')).toEqual([["a", "b"], ["x, y", 'he said "hi"']]);
  });
  it("neutralises spreadsheet formulas", () => {
    expect(csvCell("=HYPERLINK(1)")).toBe("'=HYPERLINK(1)");
    expect(csvCell("+91")).toBe("'+91");
    expect(buildCsv(["A"], [["a,b"]])).toContain('"a,b"');
  });
  it("detects TRACES columns", () => {
    const c = detectColumns(["Sr No", "PAN", "Name", "PAN Status", "Remarks"]);
    expect(c).not.toBeNull();
    expect(detectColumns(["foo", "bar"])).toBeNull();
  });
  it("maps statuses", () => {
    expect(mapTracesStatus("Valid")).toBe("VALID");
    expect(mapTracesStatus("Invalid")).toBe("INVALID");
    expect(mapTracesStatus("Valid", "Inoperative")).toBe("INOPERATIVE");
  });
});

import { splitCardholderName } from "../../kyc/kycService";
import { checkPanForm } from "../../utils/panValidation";

describe("name from card bill", () => {
  it("uses the last word as surname", () => {
    expect(splitCardholderName("MR RAHUL KUMAR SHARMA")).toEqual({ firstName: "Rahul Kumar", lastName: "Sharma" });
    expect(splitCardholderName("  priya  ")).toEqual({ firstName: "Priya", lastName: "Priya" });
    expect(splitCardholderName("")).toBeNull();
  });
  it("accepts PAN + DOB without a name", () => {
    const r = checkPanForm({ pan: "ABCPS1234K", dob: "01/01/1990" });
    expect(r.ok).toBe(true);
  });
});
