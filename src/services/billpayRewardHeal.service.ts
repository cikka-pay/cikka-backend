import { BbpsTxnStatus } from "../generated/prisma/client";
import { prisma } from "../config/prisma";
import { creditBbpsSlabRewards } from "./billpayRewards.service";

/**
 * Safety net: a SUCCESS bill payment of this user that never got a reward decision (the webhook's reward step
 * failed or ran before the user could be matched) is credited now. Idempotent: the decision is stored once and
 * every wallet entry has its own idempotency key, so a payment is never rewarded twice. Never throws.
 */
export async function healUndecidedBillpayRewards(userId: string, limit = 5): Promise<number> {
  try {
    const rows = await prisma.bbpsTransaction.findMany({
      where: { userId, status: BbpsTxnStatus.SUCCESS, rewardTier: null },
      orderBy: { createdAt: "asc" },
      take: limit,
    });
    let credited = 0;
    for (const r of rows) {
      const s = await creditBbpsSlabRewards(r as any).catch((e: any) => {
        console.error(`[BillPay rewards][ALERT] heal failed for txn ${r.id}: ${e?.message}`);
        return null;
      });
      if (s && (s.ciPointsEarned > 0 || s.cashbackEarned > 0)) credited++;
    }
    return credited;
  } catch (e: any) {
    console.error(`[BillPay rewards] heal failed for ${userId}: ${e?.message}`);
    return 0;
  }
}
