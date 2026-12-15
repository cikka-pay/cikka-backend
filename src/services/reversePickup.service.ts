/**
 * Books a return (reverse) pickup with Shipway using REAL data only:
 *  - pickup from the buyer: the order's saved phone, shipping address and pincode
 *  - delivery to the seller's verified Shipway warehouse
 * Saves the reverse AWB / courier / label / Shipway id on the Return so the return can be tracked
 * and Shipway's return webhooks can be matched back to it. Throws on missing data or Shipway failure
 * (callers must not pretend the pickup was booked).
 */
import { prisma } from "../config/prisma";
import { inferIndianStateFromPincode, shipwayService } from "./shipway.service";
import { ensureSellerShipwayWarehouse } from "./shipwayWarehouse.service";

export class ReversePickupError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ReversePickupError";
  }
}

/** Shipway order_id used for a return shipment. */
export const reverseShipwayOrderIdFor = (returnId: string) => `RET-${returnId.slice(0, 8)}`;

/** Order.customerCity is stored as "City (pincode)"; strip the pincode part. */
const cleanCity = (city?: string | null) => String(city || "").replace(/\s*\(\d{6}\)\s*$/, "").trim();

export async function bookReversePickup(
  ret: { id: string; refundAmount: any; product?: { name?: string | null; sku?: string | null } | null },
  order: {
    orderNumber: string;
    sellerId: string;
    customerName: string;
    customerPhone: string | null;
    shippingAddress: string | null;
    pincode: string | null;
    customerCity: string | null;
  },
  opts?: { refundAmount?: number }
) {
  const phone = String(order.customerPhone || "").replace(/\D/g, "").slice(-10);
  const pincode = String(order.pincode || "").trim();
  const address = String(order.shippingAddress || "").trim();
  const city = cleanCity(order.customerCity);

  const wh = await ensureSellerShipwayWarehouse(order.sellerId);

  const missing = [
    !/^[6-9]\d{9}$/.test(phone) && "buyer phone",
    !/^\d{6}$/.test(pincode) && "buyer pincode",
    !address && "buyer address",
    !wh?.pickupPincode && "seller warehouse pincode",
  ].filter(Boolean);
  if (missing.length) {
    throw new ReversePickupError(`Can't book return pickup for #${order.orderNumber}: missing ${missing.join(", ")}.`);
  }

  const result = await shipwayService.createReversePickup({
    returnId: ret.id,
    orderId: order.orderNumber,
    customerName: order.customerName,
    customerPhone: phone,
    customerAddress: address,
    customerCity: city,
    customerState: inferIndianStateFromPincode(pincode, city),
    customerPincode: pincode,
    warehouseId: wh.warehouseId,
    warehouseAddress: wh.pickupAddressLine,
    warehouseCity: wh.pickupCity,
    warehouseState: wh.pickupState,
    warehousePincode: wh.pickupPincode,
    productName: ret.product?.name || "Returned item",
    productSku: ret.product?.sku || undefined,
    refundAmount: opts?.refundAmount ?? Number(ret.refundAmount || 0),
  } as any);

  if (result.status !== "success") {
    throw new ReversePickupError(result.message || "Shipway could not book the return pickup.");
  }

  const reverseShipwayOrderId = reverseShipwayOrderIdFor(ret.id);
  await prisma.return.update({
    where: { id: ret.id },
    data: {
      reverseShipwayOrderId,
      reverseAwb: result.reverseAwb || null,
      reverseCourier: result.courier || null,
      reverseLabelUrl: result.labelUrl || null,
    },
  });

  return { ...result, reverseShipwayOrderId };
}
