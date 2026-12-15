/**
 * Local "0ms" PAN onboarding gate — PAN_VERIFICATION_AND_REWARDS_FLOW.md §3.
 * Pure functions (no DB / network). The duplicate-PAN check lives in the service.
 * Keep in sync with the app copy: src/utils/panValidation.ts (cikka-app).
 */
import crypto from "crypto";

export type PanErrorCode =
  | "NAME_REQUIRED"
  | "DOB_INVALID"
  | "DOB_UNDERAGE"
  | "PAN_INVALID_FORMAT"
  | "PAN_NOT_INDIVIDUAL"
  | "PAN_SURNAME_MISMATCH"
  | "PAN_INVALID_SEQUENCE"
  | "PAN_ALREADY_REGISTERED";

export const PAN_ERROR_MESSAGES: Record<PanErrorCode, string> = {
  NAME_REQUIRED: "Enter your First and Last Name as printed on your PAN card.",
  DOB_INVALID: "Enter a valid date of birth (DD/MM/YYYY).",
  DOB_UNDERAGE: "You must be at least 21 years old (born in 2005 or earlier) to use Cikka.",
  PAN_INVALID_FORMAT: "Enter a valid 10-character personal PAN (e.g. ABCDE1234F).",
  PAN_NOT_INDIVIDUAL: "Please enter a valid personal PAN.",
  PAN_SURNAME_MISMATCH:
    "Your PAN's 5th letter doesn't match your Last Name. Enter your name exactly as printed on your PAN.",
  PAN_INVALID_SEQUENCE: "Please enter a valid PAN number.",
  PAN_ALREADY_REGISTERED: "This PAN is already linked to another Cikka account.",
};

/** Any valid PAN shape (individual or entity) — used to tell "entity PAN" apart from "garbage". */
const GENERAL_PAN_REGEX = /^[A-Z]{3}[PCHFATBLJG][A-Z][0-9]{4}[A-Z]$/;

export const MIN_AGE_YEARS = 21;
export const MAX_BIRTH_YEAR = 2005;

const SOFT_FLAG_PREFIXES = new Set([
  "AAA", "BBB", "CCC", "XXX", "YYY", "ZZZ",
  "ABC", "XYZ", "QWE", "WER", "ERT", "ASD",
  "SDF", "ZXC", "XCV", "QAZ", "WSX",
]);

const SOFT_FLAG_DIGITS = new Set([
  "1111", "2222", "3333", "4444", "5555",
  "6666", "7777", "8888", "9999",
  "1234", "4321", "0123", "9876",
]);

export interface PanFormInput {
  firstName?: string;
  lastName?: string;
  /** "DD/MM/YYYY" */
  dob: string;
  pan: string;
}

export interface NormalizedPanForm {
  firstName?: string;
  lastName?: string;
  pan: string;
  /** UTC midnight of the birth date */
  dateOfBirth: Date;
}

export type PanCheckResult =
  | { ok: true; value: NormalizedPanForm; riskFlag: boolean; riskReasons: string[] }
  | { ok: false; errorCode: PanErrorCode; message: string; field: "firstName" | "lastName" | "dob" | "pan" };

const fail = (errorCode: PanErrorCode, field: "firstName" | "lastName" | "dob" | "pan"): PanCheckResult => ({
  ok: false,
  errorCode,
  message: PAN_ERROR_MESSAGES[errorCode],
  field,
});

/** Parses DD/MM/YYYY into a real calendar date (rejects 31/02 etc.). */
export function parseDob(raw: string): Date | null {
  const m = String(raw || "").trim().match(/^(\d{2})\/(\d{2})\/(\d{4})$/);
  if (!m) return null;
  const day = Number(m[1]);
  const month = Number(m[2]);
  const year = Number(m[3]);
  if (month < 1 || month > 12 || day < 1 || year < 1900) return null;
  const d = new Date(Date.UTC(year, month - 1, day));
  if (d.getUTCFullYear() !== year || d.getUTCMonth() !== month - 1 || d.getUTCDate() !== day) return null;
  return d;
}

/** Whole years between birth date and `now` (UTC). */
export function ageInYears(dob: Date, now: Date = new Date()): number {
  let age = now.getUTCFullYear() - dob.getUTCFullYear();
  const beforeBirthday =
    now.getUTCMonth() < dob.getUTCMonth() ||
    (now.getUTCMonth() === dob.getUTCMonth() && now.getUTCDate() < dob.getUTCDate());
  if (beforeBirthday) age -= 1;
  return age;
}

/**
 * Runs every local rule in spec order. Hard blocks return `ok: false`;
 * soft risk patterns never block and are returned as `riskReasons`.
 */
export function checkPanForm(input: PanFormInput, now: Date = new Date()): PanCheckResult {
  const firstName = String(input.firstName || "").trim().replace(/\s+/g, " ");
  const lastName = String(input.lastName || "").trim().replace(/\s+/g, " ");
  const pan = String(input.pan || "").trim().toUpperCase();

  // Names are optional: the app now sends PAN + DOB only and the name arrives later from the
  // first card bill fetch. Older app builds that still send names keep the full checks.
  const hasName = Boolean(firstName || lastName);
  if (hasName && (!firstName || !/^[A-Za-z][A-Za-z .'-]*$/.test(firstName))) return fail("NAME_REQUIRED", "firstName");
  if (hasName && (!lastName || !/^[A-Za-z][A-Za-z .'-]*$/.test(lastName))) return fail("NAME_REQUIRED", "lastName");

  const dob = parseDob(input.dob);
  if (!dob) return fail("DOB_INVALID", "dob");
  if (dob.getTime() > now.getTime()) return fail("DOB_INVALID", "dob");
  if (ageInYears(dob, now) > 120) return fail("DOB_INVALID", "dob");
  if (dob.getUTCFullYear() > MAX_BIRTH_YEAR || ageInYears(dob, now) < MIN_AGE_YEARS) {
    return fail("DOB_UNDERAGE", "dob");
  }

  // Rule 1 + 2: shape first, so a real entity PAN gets the clearer "not individual" message.
  if (!GENERAL_PAN_REGEX.test(pan)) return fail("PAN_INVALID_FORMAT", "pan");
  if (pan[3] !== "P") return fail("PAN_NOT_INDIVIDUAL", "pan");

  // Rule 3: 5th character is the initial of the surname as printed on the PAN.
  if (hasName && pan[4] !== lastName[0].toUpperCase()) return fail("PAN_SURNAME_MISMATCH", "pan");

  // Rule 4: 0000 is never issued.
  const digits = pan.slice(5, 9);
  if (digits === "0000") return fail("PAN_INVALID_SEQUENCE", "pan");

  // Soft flags — allow entry, flag for ops review.
  const riskReasons: string[] = [];
  const prefix = pan.slice(0, 3);
  if (SOFT_FLAG_PREFIXES.has(prefix)) riskReasons.push(`SUSPICIOUS_PREFIX_${prefix}`);
  if (SOFT_FLAG_DIGITS.has(digits)) riskReasons.push(`SUSPICIOUS_DIGITS_${digits}`);

  return {
    ok: true,
    value: { firstName, lastName, pan, dateOfBirth: dob },
    riskFlag: riskReasons.length > 0,
    riskReasons,
  };
}

/**
 * Secret pepper for the PAN hash. Prefers PAN_HASH_PEPPER; otherwise derives a stable
 * secret from FIELD_ENCRYPTION_KEY so production never hashes with a public constant.
 * NOTE: changing either value after launch breaks duplicate detection for existing users.
 */
export function getPanHashPepper(): string {
  const explicit = (process.env.PAN_HASH_PEPPER || "").trim();
  if (explicit) return explicit;
  const fieldKey = (process.env.FIELD_ENCRYPTION_KEY || "").trim();
  if (fieldKey) {
    return crypto.createHmac("sha256", fieldKey).update("cikka:pan-hash-pepper:v1").digest("hex");
  }
  if (process.env.NODE_ENV === "production") {
    throw new Error("PAN_HASH_PEPPER (or FIELD_ENCRYPTION_KEY) must be set in production.");
  }
  return "cikka-dev-pan-pepper";
}

export function hashPan(normalizedPan: string, pepper: string = getPanHashPepper()): string {
  return crypto.createHmac("sha256", pepper).update(normalizedPan).digest("hex");
}

/** e.g. ABCPD1234F -> ABCXX12XXF (safe for logs/support). */
export function maskPan(pan: string): string {
  const p = String(pan || "").toUpperCase();
  if (p.length !== 10) return "XXXXXXXXXX";
  return `${p.slice(0, 3)}XX${p.slice(5, 7)}XX${p[9]}`;
}
