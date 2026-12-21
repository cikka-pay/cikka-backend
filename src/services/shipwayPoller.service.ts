import { prisma } from "../config/prisma";
import { config } from "../config/env";
import { OrderStatus } from "../generated/prisma/client";
import { shipwayService } from "./shipway.service";
import { processShipwayFeedItem } from "../controllers/shipway.controller";

/**
 * Polling fallback for Shipway (no paid webhook plan). It asks Shipway for a shipment's status ONLY when a
 * status change actually matters, and feeds the answer through the exact same code the webhook uses
 * (processShipwayFeedItem), so DELIVERED -> T+7 settlement hold, RTO refunds and cancellations all work.
 *
 * Who gets polled (each at most once per run, a run is every few hours):
 *  - SHIPPED orders that left the seller at least MIN_TRANSIT_HOURS ago (a parcel is never delivered sooner).
 *  - PACKED orders with an AWB whose 48 h cancellation deadline is near/passed: if the courier already picked
 *    the parcel up, the SLA cron must not cancel it (this moves it to SHIPPED first).
 *  - Reverse pickups (returns) that are APPROVED and have a reverse AWB (refund is settled when the seller receives it).
 */
const MIN_TRANSIT_HOURS = 12;
const SLA_LOOKAHEAD_HOURS = 6;
const MAX_PER_RUN = 150;
const DELAY_MS = 400;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
let running = false;

export function shipwayPollingEnabled(): boolean {
  if (process.env.SHIPWAY_POLLING_ENABLED === "false") return false;
  if (config.shipwayMockMode) return false;
  return Boolean(config.shipwayUsername && config.shipwayLicenseKey);
}

async function fetchStatus(awb: string): Promise<{ code: string; carrier?: string } | null> {
  try {
    const res = await shipwayService.trackShipmentByAwb(awb, false);
    if (res?.status !== "success" || !res.tracking_details) return null;
    const td = res.tracking_details;
    const detail = Array.isArray(td.shipment_details) ? td.shipment_details[0] || {} : {};
    const code = String(td.shipment_status || "").trim();
    if (!code) return null;
    return { code, carrier: detail.courier_name || undefined };
  } catch (e: any) {
    console.warn(`[Shipway Poll] lookup failed for AWB ${awb}: ${e?.message || e}`);
    return null;
  }
}

export async function pollShipwayStatuses(now = new Date()) {
  const summary = { checked: 0, applied: 0, failed: 0, skipped: 0 };
  if (running || !shipwayPollingEnabled()) return summary;
  running = true;
  try {
    const transitCutoff = new Date(now.getTime() - MIN_TRANSIT_HOURS * 3600_000);
    const slaCutoff = new Date(now.getTime() + SLA_LOOKAHEAD_HOURS * 3600_000);

    const orders = await prisma.order.findMany({
      where: {
        trackingNumber: { not: null },
        OR: [
          { status: OrderStatus.SHIPPED, updatedAt: { lte: transitCutoff } },
          { status: OrderStatus.PACKED, cancellationDeadline: { not: null, lte: slaCutoff } },
        ],
      },
      select: { orderNumber: true, trackingNumber: true, courier: true },
      orderBy: { updatedAt: "asc" },
      take: MAX_PER_RUN,
    });

    const returns = await prisma.return.findMany({
      where: { status: "APPROVED" as any, reverseAwb: { not: null }, reverseShipwayOrderId: { not: null } },
      select: { reverseShipwayOrderId: true, reverseAwb: true, reverseCourier: true },
      take: 50,
    });

    const jobs: Array<{ orderId: string; awb: string; carrier?: string | null }> = [
      ...orders.map((o) => ({ orderId: o.orderNumber, awb: o.trackingNumber!, carrier: o.courier })),
      ...returns.map((r) => ({ orderId: r.reverseShipwayOrderId!, awb: r.reverseAwb!, carrier: r.reverseCourier })),
    ];

    for (const j of jobs) {
      summary.checked++;
      const st = await fetchStatus(j.awb);
      if (!st) { summary.skipped++; await sleep(DELAY_MS); continue; }
      try {
        await processShipwayFeedItem({ order_id: j.orderId, current_status: st.code, awbno: j.awb, carrier: st.carrier || j.carrier || undefined });
        summary.applied++;
      } catch (e: any) {
        summary.failed++;
        console.error(`[Shipway Poll] could not apply ${st.code} to #${j.orderId}: ${e?.message || e}`);
      }
      await sleep(DELAY_MS);
    }
    return summary;
  } finally {
    running = false;
  }
}
