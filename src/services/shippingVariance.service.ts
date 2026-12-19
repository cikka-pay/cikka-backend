/**
 * Flag 42: the shipping charge is quoted at checkout (shippingQuote.service) and booked at Pack.
 * At Pack we re-quote the courier that was actually booked at the real weight and record the difference
 * in the settlement ledgerBreakdown. Best effort: a failure here NEVER blocks Pack.
 *
 * Money model: shipping is a SELLER deduction in the settlement maths, but the seller's Razorpay Route
 * transfer is already created (on hold) at checkout for the quoted net amount and cannot be resized. So the
 * variance is recorded as a Cikka-borne cost (shippingVarianceBorneBy = "CIKKA"); finance reconciles it.
 */
import { prisma } from "../config/prisma";
import { shipwayService } from "./shipway.service";

export const SHIPPING_VARIANCE_ALERT_RUPEES = 10;
const round2 = (n: number) => Math.round(n * 100) / 100;
const norm = (s?: string | null) => String(s || "").toLowerCase().replace(/^shipway\s+/, "").replace(/[^a-z0-9]/g, "");

export async function recordShippingVarianceAtPack(
  order: { id: string; orderNumber: string; pincode?: string | null; courier?: string | null },
  bookedCourier: string | null | undefined,
  fromPincode: string | null | undefined
): Promise<{ recorded: boolean; variance?: number }> {
  try {
    const settlement: any = await prisma.settlement.findFirst({
      where: { OR: [{ orderId: order.id }, { orderNumber: order.orderNumber }] },
      orderBy: { createdAt: "desc" },
    });
    if (!settlement) return { recorded: false };
    const ledger: any = settlement.ledgerBreakdown || {};
    if (ledger.shippingAtPack) return { recorded: false };
    const quoted = Number(ledger.shipping ?? settlement.shippingFee);
    if (!Number.isFinite(quoted) || !fromPincode || !/^\d{6}$/.test(String(order.pincode || ""))) return { recorded: false };

    const items = await prisma.orderItem.findMany({
      where: { orderId: order.id },
      select: { quantity: true, product: { select: { weightGrams: true } } },
    });
    const grams = items.reduce((s: number, it: any) => s + Number(it.product?.weightGrams || 0) * Math.max(1, it.quantity || 1), 0);
    if (grams <= 0) return { recorded: false };
    const weightKg = Math.max(0.1, Math.round(grams / 10) / 100);

    const rates = await shipwayService.getCarrierRates(fromPincode, String(order.pincode), "prepaid", weightKg);
    const card: any[] = Array.isArray(rates?.rate_card) ? rates.rate_card : [];
    const want = norm(bookedCourier);
    const hit = card.find((c) => want && norm(c.courier_name || c.carrier_name) === want) || null;
    const actual = hit ? Number(hit.delivery_charge) : NaN;
    if (!Number.isFinite(actual) || actual <= 0) {
      console.warn(`[ShippingVariance] #${order.orderNumber}: no rate for booked courier "${bookedCourier}"; keeping quoted ₹${quoted}.`);
      return { recorded: false };
    }
    const variance = round2(actual - quoted);
    if (Math.abs(variance) > SHIPPING_VARIANCE_ALERT_RUPEES) {
      console.error(`[ShippingVariance][ALERT] #${order.orderNumber}: actual ₹${actual} vs quoted ₹${quoted} (variance ₹${variance}, courier ${bookedCourier}). Cikka bears the difference.`);
    }
    await prisma.settlement.update({
      where: { id: settlement.id },
      data: {
        ledgerBreakdown: {
          ...ledger,
          shippingAtPack: {
            quotedShipping: quoted,
            actualShipping: actual,
            shippingVariance: variance,
            courier: bookedCourier ?? null,
            weightKg,
            shippingVarianceBorneBy: "CIKKA",
            checkedAt: new Date().toISOString(),
          },
          quotedShipping: quoted,
          actualShipping: actual,
          shippingVariance: variance,
          courier: bookedCourier ?? null,
        },
      },
    });
    return { recorded: true, variance };
  } catch (e: any) {
    console.warn(`[ShippingVariance] #${order.orderNumber}: re-quote failed (${e.message}); original quote kept.`);
    return { recorded: false };
  }
}
