import { prisma } from "../config/prisma";

export type LogisticsRow = { status: string; courier: string | null };

export type LogisticsStats = {
  shipmentsBooked: number;
  delivered: number;
  inTransit: number;
  packedAwaitingPickup: number;
  rto: number;
  /** RTO / (shipped = in transit + delivered + RTO), percent with 1 decimal; null when nothing shipped. */
  rtoRatePct: number | null;
  couriers: { courier: string; shipments: number; sharePct: number }[];
};

/** Pure aggregation over orders that already have an AWB. */
export function aggregateLogisticsStats(rows: LogisticsRow[]): LogisticsStats {
  let delivered = 0, inTransit = 0, packed = 0, rto = 0;
  const byCourier = new Map<string, number>();
  for (const r of rows) {
    if (r.status === "DELIVERED") delivered++;
    else if (r.status === "SHIPPED") inTransit++;
    else if (r.status === "PACKED") packed++;
    else if (r.status === "RETURNED") rto++;
    const name = (r.courier || "").trim() || "Unknown";
    byCourier.set(name, (byCourier.get(name) || 0) + 1);
  }
  const shipped = inTransit + delivered + rto;
  const total = rows.length;
  return {
    shipmentsBooked: total,
    delivered,
    inTransit,
    packedAwaitingPickup: packed,
    rto,
    rtoRatePct: shipped > 0 ? Math.round((rto / shipped) * 1000) / 10 : null,
    couriers: [...byCourier.entries()]
      .map(([courier, shipments]) => ({ courier, shipments, sharePct: Math.round((shipments / total) * 1000) / 10 }))
      .sort((a, b) => b.shipments - a.shipments),
  };
}

export async function getLogisticsStats(from: Date, to: Date) {
  const where = { trackingNumber: { not: null }, createdAt: { gte: from, lte: to } } as const;
  const [rows, recent] = await Promise.all([
    prisma.order.findMany({ where: { ...where, trackingNumber: { not: "" } }, select: { status: true, courier: true } }),
    prisma.order.findMany({
      where: { ...where, trackingNumber: { not: "" } },
      orderBy: { updatedAt: "desc" },
      take: 50,
      select: {
        id: true, orderNumber: true, trackingNumber: true, courier: true, status: true, customerCity: true,
        updatedAt: true, seller: { select: { businessName: true } },
      } as any,
    }),
  ]);
  return {
    ...aggregateLogisticsStats(rows as LogisticsRow[]),
    recent: (recent as any[]).map((o) => ({
      id: o.id, orderNumber: o.orderNumber, awb: o.trackingNumber, courier: o.courier || "Unknown",
      status: o.status, city: o.customerCity, sellerName: o.seller?.businessName ?? null, updatedAt: o.updatedAt,
    })),
  };
}
