import { prisma } from "../config/prisma";
import { shipwayService } from "./shipway.service";
import { ensureSellerShipwayWarehouse } from "./shipwayWarehouse.service";
import { DEFAULT_SETTLEMENT_CONFIG } from "./settlementCalculator.service";
import { config } from "../config/env";
import { CheckoutError } from "./checkoutGuard.service";

/** Non-production only: used when a product has no weight on file. Production fails with PRODUCT_WEIGHT_MISSING instead (flag 43). */
const FALLBACK_UNIT_WEIGHT_GRAMS = 500;

export interface ShipmentQuote {
  /** Shipway courier charge before GST (the settlement adds 18% GST on top). */
  charge: number;
  courierName: string | null;
  weightKg: number;
  source: "SHIPWAY" | "FALLBACK";
}

/**
 * Actual Shipway courier charge for ONE seller shipment (all of that seller's items in the cart),
 * from the seller's pickup pincode to the buyer's pincode at the shipment's real weight.
 * The same courier is stored on the order so the seller's Pack books that courier.
 * If Shipway can't quote (outage / no rate card), falls back to the configured flat rate and says so.
 */
export async function quoteSellerShipment(params: {
  sellerId: string;
  toPincode: string;
  items: { productId: string; qty: number }[];
}): Promise<ShipmentQuote> {
  const products = await prisma.product.findMany({
    where: { id: { in: params.items.map((i) => i.productId) } },
    select: { id: true, weightGrams: true },
  });
  const grams = params.items.reduce((sum, it) => {
    const w = products.find((p) => p.id === it.productId)?.weightGrams;
    if (!(w && w > 0) && config.isProduction) {
      console.error(`[ShippingQuote][ALERT] product ${it.productId} has no weight; refusing to guess 500 g. Backfill weightGrams.`);
      throw new CheckoutError("PRODUCT_WEIGHT_MISSING", "This item can't be shipped right now. Please try again later.");
    }
    return sum + (w && w > 0 ? w : FALLBACK_UNIT_WEIGHT_GRAMS) * Math.max(1, it.qty);
  }, 0);
  const weightKg = Math.max(0.1, Math.round(grams / 10) / 100);

  try {
    const wh = await ensureSellerShipwayWarehouse(params.sellerId);
    const from = wh?.pickupPincode;
    if (from && /^\d{6}$/.test(params.toPincode)) {
      const pick = await shipwayService.selectOptimalCarrier(from, params.toPincode, "prepaid", weightKg);
      if (pick && Number(pick.delivery_charge) > 0) {
        return {
          charge: Math.round(Number(pick.delivery_charge) * 100) / 100,
          courierName: pick.courier_name || null,
          weightKg,
          source: "SHIPWAY",
        };
      }
    }
  } catch (err: any) {
    console.warn(`[ShippingQuote] Shipway rate failed for seller ${params.sellerId}: ${err.message}`);
  }
  console.warn(
    `[ShippingQuote] No Shipway rate for seller ${params.sellerId} -> ${params.toPincode} (${weightKg} kg); using flat ₹${DEFAULT_SETTLEMENT_CONFIG.shippingFee}`
  );
  return { charge: DEFAULT_SETTLEMENT_CONFIG.shippingFee, courierName: null, weightKg, source: "FALLBACK" };
}
