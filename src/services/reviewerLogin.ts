import crypto from "crypto";
import { normalizePhone } from "../utils/phone";

/**
 * App-store reviewer login (Apple / Google reviewers cannot receive an SMS OTP).
 * OFF unless ALL of these env vars are set:
 *   REVIEWER_LOGIN_ENABLED=true
 *   REVIEWER_LOGIN_PHONE=<10-digit number of a dedicated review account>
 *   REVIEWER_LOGIN_OTP=<6+ character code, give it to the reviewers in the store review notes>
 * Only that one phone number can use it. Turn the flag off after the review is approved.
 */
function cfg(): { phone: string; otp: string } | null {
  if ((process.env.REVIEWER_LOGIN_ENABLED || "").trim() !== "true") return null;
  const rawPhone = (process.env.REVIEWER_LOGIN_PHONE || "").trim();
  const otp = (process.env.REVIEWER_LOGIN_OTP || "").trim();
  if (!rawPhone || otp.length < 6) return null;
  try {
    return { phone: normalizePhone(rawPhone).phone, otp };
  } catch {
    return null;
  }
}

export function isReviewerPhone(phone: string): boolean {
  const c = cfg();
  return !!c && c.phone === phone;
}

export function isReviewerLogin(phone: string, otp: string): boolean {
  const c = cfg();
  if (!c || c.phone !== phone) return false;
  const a = crypto.createHash("sha256").update(c.otp).digest();
  const b = crypto.createHash("sha256").update(String(otp).trim()).digest();
  return crypto.timingSafeEqual(a, b);
}

export function reviewerLoginEnabled(): boolean {
  return cfg() !== null;
}
