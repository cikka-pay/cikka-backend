/**
 * Hubble voucher persistence and reconciliation.
 *
 * A Hubble order can stay PROCESSING after our short wait. The points are already debited, so such an
 * order is stored as PENDING_RECONCILE together with Hubble's own order id. A job then asks Hubble for the
 * final result: SUCCESS saves the vouchers to My Coupons, FAILED / CANCELLED / REVERSED refunds the points.
 * An order whose Hubble id we never received (timeout before any answer) can't be looked up and stays
 * PENDING_RECONCILE for manual review (an alert is logged), it is never refunded automatically.
 */
import { prisma } from "../config/prisma";
import { WalletTxType } from "../generated/prisma/client";
import { HubbleRestClient, type HubbleOrderResponse } from "./hubble-rest.service";
import { walletService } from "./wallet.service";
import { RewardsCalcService } from "./rewardsCalc.service";
import { notifyVoucherRedeemed } from "./notificationTriggers.service";
import { parseHubbleValidTill } from "../utils/voucherExpiry";

/** Saves every voucher of a successful order to My Coupons. Idempotent per voucher reference. */
export async function persistHubbleVouchers(p: {
  userId: string;
  orderReference: string;
  productId: string;
  denomination: number;
  order: Pick<HubbleOrderResponse, "vouchers" | "source">;
  fallbackBrandTitle?: string;
}): Promise<number> {
  const vouchers = Array.isArray(p.order.vouchers) ? p.order.vouchers : [];
  if (!vouchers.length) return 0;
  const { data: brand } = await HubbleRestClient.getBrandById(p.productId).catch(() => ({ data: null as any }));
  const brandTitle = brand?.title || p.fallbackBrandTitle || "Brand Voucher";
  const brandCategory = (brand?.category && brand.category[0]) || "GENERAL";
  const brandLogo = brand?.logoUrl || null;
  let saved = 0;
  for (let i = 0; i < vouchers.length; i++) {
    const v: any = vouchers[i];
    const vRef = v.id ? `${p.orderReference}_${v.id}` : `${p.orderReference}_${i}`;
    try {
      const existing = await prisma.userVoucher.findFirst({ where: { userId: p.userId, orderReference: vRef }, select: { id: true } });
      const created =
        existing ??
        (await prisma.userVoucher.create({
          data: {
            userId: p.userId,
            orderReference: vRef,
            productId: p.productId,
            brandTitle,
            brandCategory,
            brandLogo,
            cardNumber: v.cardNumber || `VCHR-${Date.now()}-${Math.floor(1000 + Math.random() * 9000)}`,
            cardPin: v.cardPin || null,
            denomination: Number(v.amount) || p.denomination,
            pointsBurned: RewardsCalcService.calculateCouponPointsRequired(Number(v.amount) || p.denomination),
            // Real expiry only from the live Hubble API response.
            validTill: p.order.source === "hubble_api" ? parseHubbleValidTill(v.validTill) : null,
            cardType: v.cardType || brand?.cardType || "CARD_AND_PIN_NO_SECURED",
            status: "ACTIVE",
          },
        }));
      saved++;
      if (!existing) {
        await notifyVoucherRedeemed({ userId: p.userId, voucherId: created.id, value: Number(v.amount) || p.denomination, brand: brandTitle })
          .catch((e: any) => console.warn("[Hubble] voucher notification failed:", e?.message));
      }
    } catch (e: any) {
      // The user was already charged: never lose the card silently.
      console.error(`[HubbleController][ALERT] voucher NOT saved to My Coupons ref=${vRef} user=${p.userId} brand=${brandTitle} cardNumber=${v.cardNumber ? "***" + String(v.cardNumber).slice(-4) : "n/a"}: ${e?.message}`);
    }
  }
  return saved;
}

export const RECONCILE_MIN_AGE_MS = 2 * 60_000;
export const RECONCILE_ALERT_AFTER_MS = 48 * 3600_000;

export type ReconcileOutcome = "PLACED" | "REFUNDED" | "STILL_PROCESSING" | "NO_PARTNER_ID" | "ERROR";

/** Resolve one PENDING_RECONCILE order with Hubble. Safe to run repeatedly (credit + voucher saves are idempotent). */
export async function reconcileHubbleOrder(
  o: { orderReference: string; userId: string; productId: string; denomination: number; points: number; hubbleOrderId: string | null; createdAt: Date },
  now = new Date(),
): Promise<ReconcileOutcome> {
  if (!o.hubbleOrderId) {
    if (now.getTime() - o.createdAt.getTime() > RECONCILE_ALERT_AFTER_MS) {
      console.error(`[HubbleReconcile][ALERT] ${o.orderReference} user=${o.userId} points=${o.points}: no Hubble order id, check with Hubble by referenceId and settle by hand`);
    }
    return "NO_PARTNER_ID";
  }
  let remote: HubbleOrderResponse | null;
  try {
    remote = await HubbleRestClient.getOrderById(o.hubbleOrderId);
  } catch (e: any) {
    console.warn(`[HubbleReconcile] lookup failed for ${o.orderReference}: ${e?.message}`);
    return "ERROR";
  }
  if (!remote) return "ERROR";

  if (remote.status === "SUCCESS" && Array.isArray(remote.vouchers) && remote.vouchers.length > 0) {
    const saved = await persistHubbleVouchers({
      userId: o.userId, orderReference: o.orderReference, productId: o.productId, denomination: o.denomination,
      order: { vouchers: remote.vouchers, source: "hubble_api" },
    });
    if (saved === remote.vouchers.length) {
      await prisma.hubbleOrder.updateMany({ where: { orderReference: o.orderReference }, data: { status: "PLACED", failureReason: null } });
      console.log(`[HubbleReconcile] ${o.orderReference} completed: ${saved} voucher(s) saved`);
      return "PLACED";
    }
    console.error(`[HubbleReconcile][ALERT] ${o.orderReference}: Hubble SUCCESS but only ${saved}/${remote.vouchers.length} vouchers saved`);
    return "ERROR";
  }

  if (remote.status === "FAILED" || remote.status === "CANCELLED" || remote.status === "REVERSED") {
    // Same idempotency key as the immediate rollback path: it can never credit twice.
    await walletService.creditPoints(o.userId, o.points, WalletTxType.EARN_ADMIN, {
      description: "Voucher Points Restored",
      idempotencyKey: `HUBBLE_ORDER_ROLLBACK:${o.orderReference}`,
      redemptionId: o.orderReference,
      pool: "MAIN",
    });
    await prisma.hubbleOrder.updateMany({
      where: { orderReference: o.orderReference },
      data: { status: "FAILED_REFUNDED", failureReason: String(remote.failureReason || `Hubble order ${remote.status.toLowerCase()}`).slice(0, 500) },
    });
    console.log(`[HubbleReconcile] ${o.orderReference} ${remote.status}: ${o.points} points refunded`);
    return "REFUNDED";
  }

  if (now.getTime() - o.createdAt.getTime() > RECONCILE_ALERT_AFTER_MS) {
    console.error(`[HubbleReconcile][ALERT] ${o.orderReference} user=${o.userId} still ${remote.status} at Hubble after 48h`);
  }
  return "STILL_PROCESSING";
}

/** Cron entry: reconcile pending orders that have a Hubble order id. */
export async function reconcilePendingHubbleOrders(now = new Date(), limit = 50): Promise<{ checked: number; placed: number; refunded: number }> {
  const rows = await prisma.hubbleOrder.findMany({
    where: { status: "PENDING_RECONCILE", updatedAt: { lt: new Date(now.getTime() - RECONCILE_MIN_AGE_MS) } },
    orderBy: { createdAt: "asc" },
    take: limit,
  });
  let placed = 0;
  let refunded = 0;
  for (const r of rows) {
    const out = await reconcileHubbleOrder(r as any, now).catch((e: any) => {
      console.error(`[HubbleReconcile] ${r.orderReference} failed: ${e?.message}`);
      return "ERROR" as ReconcileOutcome;
    });
    if (out === "PLACED") placed++;
    if (out === "REFUNDED") refunded++;
  }
  return { checked: rows.length, placed, refunded };
}
