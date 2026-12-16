import type { JobHandler } from "../../lib/jobs";
import type { CikkaPayload } from "../definitions";

/**
 * Retry of a Mall cashback debit (main cash) that failed after the discount had already been
 * given. Idempotent per order (ledger key MALL_CASHBACK:<orderNumber>); throws so the queue retries.
 */
export const mallCashbackDebitHandler: JobHandler<CikkaPayload<"mall.cashback.debit">> = async (p) => {
  const { debitMainCashShares } = await import("../../services/mallCashback.service");
  await debitMainCashShares(p.userId, p.shares);
};
