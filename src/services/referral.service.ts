import { prisma } from "../config/prisma";
import { WalletTxType } from "../generated/prisma/client";
import { walletService } from "./wallet.service";
import { createUserNotificationSafely } from "../utils/userNotifications";

export const REFERRAL_BONUS_CI_POINTS = 300; // to the referrer (6 CI Points = ₹1 → ₹50)
/** Welcome bonus for the referred friend on their first payment (6 CI Points = ₹1 → ~₹16.67). */
export const REFERRED_WELCOME_BONUS_CI_POINTS = 100;

/** Returns the user's real referral code, generating it (same `CI` + id format as sign-up) if missing. */
export async function ensureReferralCode(userId: string): Promise<string | null> {
  if (!userId) return null;
  const u = await prisma.user.findUnique({ where: { id: userId }, select: { id: true, referralCode: true } });
  if (!u) return null;
  if (u.referralCode) return u.referralCode;
  const generated = `CI${u.id.slice(-6).toUpperCase()}`;
  const updated = await prisma.user
    .update({ where: { id: u.id }, data: { referralCode: generated }, select: { referralCode: true } })
    .catch(() => null);
  return updated?.referralCode ?? null;
}

function maskPhone(phone?: string | null): string {
  const d = String(phone || "").replace(/\D/g, "").slice(-10);
  return d.length === 10 ? `+91 ${d.slice(0, 2)}••••••${d.slice(-2)}` : "Cikka member";
}

/**
 * Credits 300 CI Points to the referrer when a referred new user completes
 * their first successful payment (Mall Order or BBPS Bill Pay).
 * Uses an atomic updateMany guard so the bonus can only be awarded once.
 */
export async function awardReferralBonusIfEligible(userId: string): Promise<{ awarded: boolean }> {
  if (!userId) return { awarded: false };

  const claimed = await prisma.user.updateMany({
    where: {
      id: userId,
      referredById: { not: null },
      referralRewarded: false,
    },
    data: { referralRewarded: true },
  });

  if (claimed.count === 0) {
    return { awarded: false };
  }

  const referredUser = await prisma.user.findUnique({
    where: { id: userId },
    select: { referredById: true },
  });

  const referrerId = referredUser?.referredById;
  if (!referrerId || referrerId === userId) {
    return { awarded: false };
  }

  try {
    await walletService.creditPoints(referrerId, REFERRAL_BONUS_CI_POINTS, WalletTxType.EARN_REFERRAL, {
      idempotencyKey: `EARN_REFERRAL:${userId}`,
      description: `Referral bonus (${REFERRAL_BONUS_CI_POINTS} CI Points) on friend's first payment`,
    });
    // Friend's welcome bonus — separate idempotency key, failure must not undo the referrer's credit.
    await walletService
      .creditPoints(userId, REFERRED_WELCOME_BONUS_CI_POINTS, WalletTxType.EARN_REFERRAL, {
        idempotencyKey: `EARN_REFERRAL_WELCOME:${userId}`,
        description: `Welcome bonus (${REFERRED_WELCOME_BONUS_CI_POINTS} CI Points) for joining via a friend's invite`,
      })
      .then(() =>
        createUserNotificationSafely({
          userId,
          category: "rewards",
          title: `You earned ${REFERRED_WELCOME_BONUS_CI_POINTS} CI Points`,
          body: "Welcome bonus for joining Cikka with a friend's invite.",
          screen: "wallet",
          actionLabel: "View Points",
          metadata: { type: "REFERRAL_WELCOME" },
        }),
      )
      .catch((e: any) => console.warn(`[Referral Welcome] Failed for ${userId}:`, e?.message || e));
    await createUserNotificationSafely({
      userId: referrerId,
      category: "rewards",
      title: `You earned ${REFERRAL_BONUS_CI_POINTS} CI Points`,
      body: "Your friend made their first payment on Cikka. Thanks for spreading the word!",
      screen: "wallet",
      actionLabel: "View Points",
      metadata: { type: "REFERRAL_BONUS", referredUserId: userId },
    }).catch(() => {});
    return { awarded: true };
  } catch (err: any) {
    // Roll back the flag if crediting failed so a retry can succeed
    await prisma.user
      .update({
        where: { id: userId },
        data: { referralRewarded: false },
      })
      .catch(() => {});
    console.warn(`[Referral Bonus] Failed to credit referrer ${referrerId} for user ${userId}:`, err?.message || err);
    return { awarded: false };
  }
}
