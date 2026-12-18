import { z } from "zod";

/** Parse "YYYY-MM-DD" as a real calendar date (UTC). Returns null when invalid. */
export function parseIsoDate(value: string): Date | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!m) return null;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  const dt = new Date(Date.UTC(y, mo - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== mo - 1 || dt.getUTCDate() !== d) return null;
  return dt;
}

export function isAtLeast18(dob: Date, now: Date = new Date()): boolean {
  const cutoff = new Date(Date.UTC(now.getUTCFullYear() - 18, now.getUTCMonth(), now.getUTCDate()));
  return dob.getTime() <= cutoff.getTime();
}

export const signatoryDobSchema = z
  .string()
  .trim()
  .refine((v) => parseIsoDate(v) !== null, { message: "Enter a valid date of birth (YYYY-MM-DD)" })
  .refine((v) => {
    const d = parseIsoDate(v);
    return !d || d.getTime() <= Date.now();
  }, { message: "Date of birth cannot be in the future" })
  .refine((v) => {
    const d = parseIsoDate(v);
    return !d || d.getTime() > Date.now() || isAtLeast18(d);
  }, { message: "Signatory must be at least 18 years old" });

/** PATCH /onboarding/step/3 — other fields pass through untouched. */
export const updateStep3Schema = z
  .object({ signatoryDob: signatoryDobSchema.optional() })
  .passthrough();
