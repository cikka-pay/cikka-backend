/**
 * orderPayCard.service.ts — remember WHICH card paid a Mall / C-Cart order (Primary Card scoring only).
 * Best effort: never throws, never blocks or fails the order. Card payments only; UPI / netbanking stay null.
 * Source of truth is the Razorpay payment (card.last4 / network / issuer); a saved-token payment falls back to UserSavedCard.
 */
import { prisma } from "../config/prisma";
import { razorpayService } from "./razorpay.service";

export interface PayCardInfo {
  payCardLast4: string;
  payCardNetwork: string | null;
  payCardBank: string | null;
  payCardSource: "RAZORPAY" | "SAVED_CARD";
}

/** Pure: Razorpay payment (method + card + token) -> columns, or null when it was not a card payment / last4 unknown. */
export function derivePayCard(
  p: { method?: string; token_id?: string | null; card?: { last4?: string; network?: string; issuer?: string } | null } | null,
  saved?: { last4?: string; bankName?: string; cardNetwork?: string } | null
): PayCardInfo | null {
  if (!p || String(p.method || "").toLowerCase() !== "card") return null;
  const rzLast4 = String(p.card?.last4 || "").replace(/\D/g, "").slice(-4);
  if (rzLast4.length === 4) {
    return {
      payCardLast4: rzLast4,
      payCardNetwork: p.card?.network ? String(p.card.network).toUpperCase() : saved?.cardNetwork?.toUpperCase() ?? null,
      payCardBank: p.card?.issuer ? String(p.card.issuer) : saved?.bankName ?? null,
      payCardSource: "RAZORPAY",
    };
  }
  const sLast4 = String(saved?.last4 || "").replace(/\D/g, "").slice(-4);
  if (sLast4.length === 4) {
    return {
      payCardLast4: sLast4,
      payCardNetwork: saved?.cardNetwork ? saved.cardNetwork.toUpperCase() : null,
      payCardBank: saved?.bankName ?? null,
      payCardSource: "SAVED_CARD",
    };
  }
  return null;
}

export async function recordOrderPayCard(orderIds: string[], razorpayPaymentId: string): Promise<void> {
  try {
    const ids = (orderIds || []).filter(Boolean);
    if (ids.length === 0 || !razorpayPaymentId) return;
    const p = await razorpayService.fetchPaymentCardInfo(razorpayPaymentId);
    if (!p || String(p.method).toLowerCase() !== "card") return;
    let saved: { last4?: string; bankName?: string; cardNetwork?: string } | null = null;
    if (p.token_id) {
      saved = await prisma.userSavedCard.findUnique({
        where: { razorpayTokenId: p.token_id },
        select: { last4: true, bankName: true, cardNetwork: true },
      });
    }
    const info = derivePayCard(p, saved);
    if (!info) return;
    await prisma.order.updateMany({ where: { id: { in: ids } }, data: info });
  } catch (e: any) {
    console.warn(`[OrderPayCard] not recorded (non-fatal): ${e?.message}`);
  }
}
