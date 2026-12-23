import { beforeEach, describe, expect, it, vi } from "vitest";

/* ── in-memory fake of the bits of Prisma these services use ── */
type U = Record<string, any>;
const db: { users: U[]; addresses: { userId: string }[] } = { users: [], addresses: [] };
const match = (u: U, where: any): boolean =>
  Object.entries(where || {}).every(([k, v]: [string, any]) => {
    if (k === "OR") return v.some((w: any) => match(u, w));
    if (k === "NOT") return !match(u, v);
    if (v && typeof v === "object" && !(v instanceof Date)) {
      if ("not" in v) return v.not === null ? u[k] != null : u[k] !== v.not;
      return false;
    }
    return v === null ? u[k] == null : u[k] === v;
  });
const pick = (u: U | undefined) =>
  u ? { ...u, _count: { addresses: db.addresses.filter((a) => a.userId === u.id).length } } : null;

vi.mock("../../config/prisma", () => ({
  prisma: {
    user: {
      findUnique: vi.fn(async ({ where }: any) => pick(db.users.find((u) => match(u, where)))),
      findFirst: vi.fn(async ({ where }: any) => pick(db.users.find((u) => match(u, where)))),
      update: vi.fn(async ({ where, data }: any) => {
        const u = db.users.find((x) => match(x, where))!;
        for (const k of ["alternatePhone", "email"]) {
          if (data[k] && db.users.some((o) => o !== u && o[k] === data[k])) throw Object.assign(new Error("dup"), { code: "P2002" });
        }
        Object.assign(u, data);
        return u;
      }),
      updateMany: vi.fn(async ({ where, data }: any) => {
        const hits = db.users.filter((u) => match(u, where));
        hits.forEach((u) => Object.assign(u, data));
        return { count: hits.length };
      }),
    },
  },
}));
vi.mock("../../services/loginOtp.store", () => ({ issueLoginOtp: vi.fn(async () => {}), consumeLoginOtp: vi.fn(async () => false) }));
vi.mock("../../external", () => ({ otpService: { sendSms: vi.fn(async () => {}) } }));
vi.mock("../../services/wallet.service", () => ({
  walletService: { creditPoints: vi.fn(async () => ({})), creditCash: vi.fn(async () => ({})) },
}));
vi.mock("../../utils/userNotifications", () => ({ createUserNotificationSafely: vi.fn(async () => {}) }));
vi.mock("../../services/referral.service", () => ({ triggerReferralOnProfileComplete: vi.fn(async () => {}) }));

import { walletService } from "../../services/wallet.service";
import {
  applyRewardBoost,
  creditJoinerBonus,
  getProfileCompletion,
  sendAlternatePhoneOtp,
  updateProfileDetails,
  verifyAlternatePhoneOtp,
} from "../../services/profileCompletion.service";

const user = (o: U = {}): U => ({
  id: "u1", phone: "+919800000001", email: null, firstName: null, lastName: null,
  alternatePhone: null, alternatePhoneVerifiedAt: null,
  profileCompletedAt: null, joinerBonusCreditedAt: null, rewardBoostGrantedAt: null, rewardBoostUsedAt: null,
  rewardBoostUsedRef: null, ...o,
});

beforeEach(() => {
  db.users = [user()];
  db.addresses = [];
  vi.clearAllMocks();
  process.env.ALT_PHONE_MOCK_OTP = "true";
});

describe("joiner bonus (paid once when the profile is complete)", () => {
  const completeProfile = async () => {
    db.addresses.push({ userId: "u1" });
    db.users[0].alternatePhone = "+919876543210";
    db.users[0].alternatePhoneVerifiedAt = new Date();
    await updateProfileDetails("u1", { email: "a@b.com" });
  };

  it("completes the profile without an alternate phone (it is optional)", async () => {
    db.addresses.push({ userId: "u1" });
    await updateProfileDetails("u1", { email: "a@b.com" });
    expect(db.users[0].profileCompletedAt).toBeTruthy();
    expect(walletService.creditCash).toHaveBeenCalledTimes(1);
  });

  it("does not pay before the profile is complete", async () => {
    expect(await creditJoinerBonus("u1")).toBe(false);
    expect(walletService.creditCash).not.toHaveBeenCalled();
  });

  it("pays once on profile completion (no PAN / KYC needed)", async () => {
    await completeProfile();
    expect(db.users[0].profileCompletedAt).toBeTruthy();
    expect(walletService.creditCash).toHaveBeenCalledWith("u1", 5000, "EARN_CASHBACK", expect.objectContaining({ idempotencyKey: "JOINER_BONUS_CASH:u1" }));
    expect(walletService.creditPoints).toHaveBeenCalledWith("u1", 300, "EARN_SIGNUP", expect.objectContaining({ idempotencyKey: "JOINER_BONUS_POINTS:u1" }));
    expect(db.users[0].rewardBoostGrantedAt).toBeTruthy();
    expect(await creditJoinerBonus("u1")).toBe(false); // no second payment
    expect(walletService.creditCash).toHaveBeenCalledTimes(1);
  });
});

describe("reward boost", () => {
  it("adds base × 0.3 extra points once, then never again", async () => {
    db.users[0].rewardBoostGrantedAt = new Date();
    expect(await applyRewardBoost("u1", 600, "BBPS:t1", "bill")).toBe(180);
    expect(walletService.creditPoints).toHaveBeenCalledWith("u1", 180, "EARN_BOOST", expect.objectContaining({ idempotencyKey: "EARN_BOOST:BBPS:t1" }));
    expect(await applyRewardBoost("u1", 600, "BBPS:t2", "bill")).toBe(0);
  });
  it("re-credits idempotently when the same transaction is retried", async () => {
    db.users[0].rewardBoostGrantedAt = new Date();
    await applyRewardBoost("u1", 100, "ORDER:o1", "order");
    expect(await applyRewardBoost("u1", 100, "ORDER:o1", "order")).toBe(30);
  });
  it("does nothing without a granted boost", async () => {
    expect(await applyRewardBoost("u1", 600, "BBPS:t1", "bill")).toBe(0);
  });
});

describe("alternate number", () => {
  it("verifies with the mock OTP and shows it masked", async () => {
    await sendAlternatePhoneOtp("u1", "9876543210");
    const s = await verifyAlternatePhoneOtp("u1", "9876543210", "111111");
    expect(db.users[0].alternatePhone).toBe("+919876543210");
    expect(s?.items.alternatePhone.value).toBe("+91 98XXXXXX10");
  });
  it("rejects a wrong code", async () => {
    await sendAlternatePhoneOtp("u1", "9876543210");
    await expect(verifyAlternatePhoneOtp("u1", "9876543210", "123456")).rejects.toMatchObject({ code: "INVALID_OTP" });
  });
  it("rejects a number that is another account's main or alternate number", async () => {
    db.users.push(user({ id: "u2", phone: "+919876543210" }));
    await expect(sendAlternatePhoneOtp("u1", "9876543210")).rejects.toMatchObject({ code: "PHONE_TAKEN" });
  });
  it("never accepts the fixed 111111 code when the mock OTP is off (production default)", async () => {
    process.env.ALT_PHONE_MOCK_OTP = "false";
    await expect(verifyAlternatePhoneOtp("u1", "9876543210", "111111")).rejects.toMatchObject({ code: "INVALID_OTP" });
    expect(db.users[0].alternatePhone).toBeNull();
  });
});

describe("checklist", () => {
  it("counts name + email + address (alternate phone is optional)", async () => {
    const s = await getProfileCompletion("u1");
    expect(s?.progress).toEqual({ done: 0, total: 3 });
    expect(s?.items.alternatePhone.optional).toBe(true);
    expect(s?.boost.label).toBe("1.3X");
  });
});
