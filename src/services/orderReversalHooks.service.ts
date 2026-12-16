import { onMallOrderReversedReferral } from "./referral.service";

/**
 * Called when a Mall order is reversed (cancelled pre-dispatch, RTO, returned). Hooks must be
 * idempotent and must never throw into the order flow.
 */
export async function onOrderReversed(orderId: string): Promise<void> {
  try {
    await onMallOrderReversedReferral(orderId);
  } catch (e: any) {
    console.error(`[OrderReversalHooks] referral reversal failed for ${orderId}: ${e?.message || e}`);
  }
}
