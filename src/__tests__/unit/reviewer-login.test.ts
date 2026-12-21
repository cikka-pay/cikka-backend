import { describe, it, expect, afterEach } from "vitest";
import { normalizePhone } from "../../utils/phone";
import { isReviewerLogin, isReviewerPhone, reviewerLoginEnabled } from "../../services/reviewerLogin";

const KEYS = ["REVIEWER_LOGIN_ENABLED", "REVIEWER_LOGIN_PHONE", "REVIEWER_LOGIN_OTP"];
afterEach(() => KEYS.forEach((k) => delete process.env[k]));

describe("reviewer login (store review)", () => {
  it("is off by default", () => {
    expect(reviewerLoginEnabled()).toBe(false);
    expect(isReviewerLogin(normalizePhone("9876500000").phone, "482913")).toBe(false);
  });

  it("is off when the flag is not exactly 'true' or the OTP is too short", () => {
    process.env.REVIEWER_LOGIN_PHONE = "9876500000";
    process.env.REVIEWER_LOGIN_OTP = "482913";
    expect(reviewerLoginEnabled()).toBe(false);
    process.env.REVIEWER_LOGIN_ENABLED = "true";
    process.env.REVIEWER_LOGIN_OTP = "123";
    expect(reviewerLoginEnabled()).toBe(false);
  });

  it("accepts only the configured phone with the configured code", () => {
    process.env.REVIEWER_LOGIN_ENABLED = "true";
    process.env.REVIEWER_LOGIN_PHONE = "9876500000";
    process.env.REVIEWER_LOGIN_OTP = "482913";
    expect(isReviewerPhone(normalizePhone("9876500000").phone)).toBe(true);
    expect(isReviewerPhone(normalizePhone("9876500001").phone)).toBe(false);
    expect(isReviewerLogin(normalizePhone("9876500000").phone, "482913")).toBe(true);
    expect(isReviewerLogin(normalizePhone("9876500000").phone, "000000")).toBe(false);
    expect(isReviewerLogin(normalizePhone("9876500001").phone, "482913")).toBe(false);
  });
});
