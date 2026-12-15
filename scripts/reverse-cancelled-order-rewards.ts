/**
 * One-off backfill: take back purchase rewards (CI Points, cashback, boost) from Mall orders that were
 * cancelled before cancellation started reversing them. Safe to re-run (each reversal is idempotent).
 *
 *   npx tsx scripts/reverse-cancelled-order-rewards.ts
 */
import "dotenv/config";
import { prisma } from "../src/config/prisma";
import { OrderStatus } from "../src/generated/prisma/client";
import { reverseMallPurchaseRewards } from "../src/services/orderRewardsReversal.service";

async function main() {
  const orders = await prisma.order.findMany({
    where: { status: OrderStatus.CANCELLED, userId: { not: null } },
    select: { id: true, orderNumber: true, userId: true, totalAmount: true },
  });
  console.log(`Checking ${orders.length} cancelled order(s)…`);
  for (const o of orders) {
    try {
      const r = await reverseMallPurchaseRewards(o);
      if (r.pointsReversed || r.cashbackReversed) {
        console.log(`#${o.orderNumber}: reversed ${r.pointsReversed} CI Points, ₹${r.cashbackReversed} cashback`);
      }
    } catch (err: any) {
      console.error(`#${o.orderNumber}: ${err?.message}`);
    }
  }
  console.log("Done.");
}

main()
  .catch((e) => {
    console.error(e);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
