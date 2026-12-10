/**
 * TRACES CSV helpers.
 *
 * Export: one row per submission — Sr No, PAN, Name, Date of Birth, Submission ID.
 * Import: TRACES result files vary in layout, so columns are detected by header name
 *         (PAN / status / name / remarks / submission id) instead of fixed positions.
 *         Adjust HEADER_HINTS / mapTracesStatus once a real TRACES result file is available.
 */

export type TracesOutcome = "VALID" | "INVALID" | "INOPERATIVE" | "NAME_MISMATCH" | "DOB_MISMATCH" | "UNKNOWN";

/** RFC 4180 parser (quotes, escaped quotes, CRLF/LF, BOM). */
export function parseCsv(text: string): string[][] {
  const src = text.replace(/^﻿/, "");
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let inQuotes = false;
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    if (inQuotes) {
      if (c === '"') {
        if (src[i + 1] === '"') {
          field += '"';
          i++;
        } else inQuotes = false;
      } else field += c;
      continue;
    }
    if (c === '"') inQuotes = true;
    else if (c === ",") {
      row.push(field);
      field = "";
    } else if (c === "\n" || c === "\r") {
      if (c === "\r" && src[i + 1] === "\n") i++;
      row.push(field);
      field = "";
      if (row.some((v) => v.trim() !== "")) rows.push(row);
      row = [];
    } else field += c;
  }
  if (field !== "" || row.length) {
    row.push(field);
    if (row.some((v) => v.trim() !== "")) rows.push(row);
  }
  return rows;
}

/** Escapes a value for CSV, neutralising spreadsheet formula injection (= + - @ tab CR). */
export function csvCell(value: unknown): string {
  let v = value === null || value === undefined ? "" : String(value);
  if (/^[=+\-@\t\r]/.test(v)) v = `'${v}`;
  return /[",\r\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v;
}

export function buildCsv(header: string[], rows: unknown[][]): string {
  return [header, ...rows].map((r) => r.map(csvCell).join(",")).join("\r\n") + "\r\n";
}

const norm = (h: string) => h.toLowerCase().replace(/[^a-z0-9]/g, "");

const HEADER_HINTS = {
  pan: ["pan", "panno", "pannumber", "permanentaccountnumber"],
  status: ["status", "panstatus", "result", "validity", "verificationstatus", "remarks1"],
  name: ["name", "nameasperpan", "nameinpan", "panholdername"],
  remarks: ["remarks", "remark", "reason", "message", "comments", "nameremarks"],
  submissionId: ["submissionid", "referenceid", "refid", "id"],
} as const;

export interface DetectedColumns {
  pan: number;
  status: number;
  name: number;
  remarks: number;
  submissionId: number;
}

export function detectColumns(header: string[]): DetectedColumns | null {
  const h = header.map(norm);
  const find = (hints: readonly string[]) => {
    for (const hint of hints) {
      const i = h.indexOf(hint);
      if (i >= 0) return i;
    }
    return h.findIndex((x) => hints.some((hint) => x.includes(hint) && hint.length >= 4));
  };
  const pan = find(HEADER_HINTS.pan);
  const status = find(HEADER_HINTS.status);
  if (pan < 0 || status < 0) return null;
  return {
    pan,
    status,
    name: find(HEADER_HINTS.name),
    remarks: find(HEADER_HINTS.remarks),
    submissionId: find(HEADER_HINTS.submissionId),
  };
}

/** Maps a TRACES status/remark text to an outcome. Order matters (e.g. "invalid" contains "valid"). */
export function mapTracesStatus(statusText: string, remarksText = ""): TracesOutcome {
  const s = `${statusText} ${remarksText}`.toLowerCase();
  if (!s.trim()) return "UNKNOWN";
  if (/inoperative|in-operative|not\s*operative|aadhaar.*not.*link|not.*linked/.test(s)) return "INOPERATIVE";
  if (/name\s*(does\s*not|doesn'?t|not)\s*match|name\s*mismatch|name.*not.*match/.test(s)) return "NAME_MISMATCH";
  if (/(dob|date\s*of\s*birth).*(mismatch|not\s*match)/.test(s)) return "DOB_MISMATCH";
  if (/invalid|not\s*found|does\s*not\s*exist|no\s*record|deleted|fake|deactivated|cancelled/.test(s)) return "INVALID";
  if (/\bvalid\b|\bactive\b|\bexisting\b|\boperative\b/.test(s)) return "VALID";
  return "UNKNOWN";
}

export const OUTCOME_REASON: Record<Exclude<TracesOutcome, "VALID">, string> = {
  INVALID: "TRACES could not find this PAN. Please re-check the PAN you entered.",
  INOPERATIVE: "This PAN is inoperative (usually not linked with Aadhaar). Link it and re-submit.",
  NAME_MISMATCH: "Your name doesn't match the name on the PAN. Enter it exactly as printed on the card.",
  DOB_MISMATCH: "Your date of birth doesn't match the PAN records.",
  UNKNOWN: "We couldn't confirm this PAN. Our team will review it.",
};
