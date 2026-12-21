/**
 * Backfill legacy Seller payouts/settlements that predate `transferStatus = "PENDING_TRANSFER"`
 * or lack a transfer attempt.
 *
 * Usage:
 *   npx tsx scripts/backfill-payouts.ts           # dry-run (default)
 *   npx tsx scripts/backfill-payouts.ts --execute # update legacy rows & trigger payout retries
 */
import "dotenv/config";
import { prisma } from "../src/config/prisma";
import { retryPendingCcartPayouts, retryPendingMallPayouts } from "../src/services/ccartPayout.service";

async function main() {
  const execute = process.argv.includes("--execute");
  console.log(`[Backfill Payouts] Mode: ${execute ? "EXECUTE" : "DRY-RUN"}`);

  const legacyRows = await prisma.settlement.findMany({
    where: {
      razorpayTransferId: null,
      netPayable: { gt: 0 },
      status: "PENDING",
      OR: [{ transferStatus: null }, { transferStatus: "PENDING" }],
    } as any,
    select: {
      id: true,
      sellerId: true,
      orderId: true,
      orderNumber: true,
      category: true,
      netPayable: true,
      razorpayPaymentId: true,
      transferStatus: true,
      createdAt: true,
    } as any,
    orderBy: { createdAt: "asc" },
  });

  console.log(`[Backfill Payouts] Found ${legacyRows.length} legacy settlement(s) without a transfer.`);

  let eligibleIds: string[] = [];
  let skippedCancelled = 0;

  for (const row of legacyRows as any[]) {
    if (row.orderId) {
      const order = await prisma.order.findUnique({
        where: { id: row.orderId },
        select: { status: true },
      });
      const st = String(order?.status || "").toUpperCase();
      if (/CANCEL|RETURN|RTO|REFUND/.test(st)) {
        skippedCancelled++;
        continue;
      }
    }
    eligibleIds.push(row.id);
  }

  console.log(
    `[Backfill Payouts] Eligible: ${eligibleIds.length}, Skipped (cancelled/returned): ${skippedCancelled}`
  );

  if (!execute) {
    console.log("[Backfill Payouts] Dry-run complete. Re-run with --execute to apply.");
    return;
  }

  if (eligibleIds.length > 0) {
    const updated = await prisma.settlement.updateMany({
      where: { id: { in: eligibleIds }, razorpayTransferId: null } as any,
      data: { transferStatus: "PENDING_TRANSFER" } as any,
    });
    console.log(`[Backfill Payouts] Marked ${updated.count} settlement(s) as PENDING_TRANSFER.`);
  }

  const ccartRes = await retryPendingCcartPayouts();
  const mallRes = await retryPendingMallPayouts();
  console.log("[Backfill Payouts] C-Cart retry result:", JSON.stringify(ccartRes));
  console.log("[Backfill Payouts] Mall retry result:", JSON.stringify(mallRes));
}

main()
  .catch((err) => {
    console.error("[Backfill Payouts] Failed:", err);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });

