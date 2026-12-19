import { config } from "../config/env";

/** Non-production placeholder only. Never used in production (flag N8). */
export const DEV_PLACEHOLDER_PHONE = "9000000000";

export class PhoneRequiredError extends Error {
  code = "PHONE_REQUIRED" as const;
  httpStatus = 400;
  status = 400;
  constructor() {
    super("A verified mobile number is required to continue. Please add your phone number to your profile.");
  }
}

/** Last 10 digits of a valid Indian mobile, or null. */
export function cleanIndianMobile(raw: unknown): string | null {
  const d = String(raw ?? "").replace(/\D/g, "").slice(-10);
  return /^[6-9]\d{9}$/.test(d) ? d : null;
}

/**
 * The buyer's real phone. In production a missing/invalid phone throws PHONE_REQUIRED instead of
 * silently inventing one; outside production a placeholder keeps dev/test flows working.
 */
export function requirePhone(...candidates: unknown[]): string {
  for (const c of candidates) {
    const p = cleanIndianMobile(c);
    if (p) return p;
  }
  if (config.isProduction) throw new PhoneRequiredError();
  return DEV_PLACEHOLDER_PHONE;
}
