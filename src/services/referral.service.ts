import { prisma } from "../config/prisma";
import { WalletTxType } from "../generated/prisma/client";
import { walletService } from "./wallet.service";

export const REFERRAL_BONUS_CI_POINTS = 300;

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
