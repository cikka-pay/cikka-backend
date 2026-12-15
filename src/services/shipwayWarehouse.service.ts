import { prisma } from "../config/prisma";
import { inferIndianStateFromPincode, shipwayService } from "./shipway.service";

export interface ResolvedSellerWarehouse {
  warehouseId?: string;
  pickupPincode: string;
  pickupCity: string;
  pickupState: string;
  pickupAddressLine: string;
}

/**
 * Ensures the seller's real pickupAddress (from Seller Onboarding / Settings) is registered
 * as a Pickup Warehouse in Shipway and caches its `shipwayWarehouseId` inside `pickupAddress` JSON.
 */
export async function ensureSellerShipwayWarehouse(sellerId: string): Promise<ResolvedSellerWarehouse> {
  const seller = await prisma.seller.findUnique({
    where: { id: sellerId },
    include: { onboarding: true },
  });

  const pickup = (seller?.onboarding?.pickupAddress as Record<string, any> | null) || {};
  const pickupPincode = String(pickup.pincode || pickup.pin || "").replace(/\D/g, "").slice(0, 6);
  const pickupCity = String(pickup.city || "").trim();
  const pickupState =
    String(pickup.state || "").trim() ||
    (pickupPincode ? inferIndianStateFromPincode(pickupPincode, pickupCity) : "");
  const pickupAddressLine = String(pickup.line1 || pickup.address || "").trim();

  if (
    pickup.shipwayWarehouseId &&
    (!pickup.shipwayWarehousePincode || pickup.shipwayWarehousePincode === pickupPincode)
  ) {
    return {
      warehouseId: String(pickup.shipwayWarehouseId),
      pickupPincode,
      pickupCity,
      pickupState,
      pickupAddressLine,
    };
  }

  if (!seller || !pickupPincode || !pickupAddressLine) {
    return {
      warehouseId: pickup.shipwayWarehouseId ? String(pickup.shipwayWarehouseId) : undefined,
      pickupPincode,
      pickupCity,
      pickupState,
      pickupAddressLine,
    };
  }

  let resolvedWarehouseId: string | undefined;

  // 1. Check if a Shipway warehouse already exists for this seller's pincode & address/name
  let liveWarehouses: any[] = [];
  try {
    const existing = await shipwayService.getWarehouses();
    liveWarehouses = existing.warehouses || [];
    const sellerLabel = (seller.businessName || seller.onboarding?.signatoryName || "").toLowerCase();
    const match = liveWarehouses.find((w: any) => {
      const wPin = String(w.pincode || w.pin_code || w.zipcode || "").trim();
      if (wPin !== pickupPincode) return false;
      const wName = String(w.warehouse_name || w.name || w.title || "").toLowerCase();
      const wAddr = String(w.address || w.address_1 || "").toLowerCase();
      return (
        (sellerLabel && wName.includes(sellerLabel.slice(0, 8))) ||
        (pickupAddressLine && wAddr.includes(pickupAddressLine.toLowerCase().slice(0, 10)))
      );
    });
    if (match?.warehouse_id || match?.id) {
      resolvedWarehouseId = String(match.warehouse_id || match.id);
    }
  } catch {
    // Non-fatal: proceed to createWarehouse
  }

  // 2. Create warehouse in Shipway from the seller's real pickup address
  if (!resolvedWarehouseId) {
    const created = await shipwayService.createWarehouse({
      name: `${seller.businessName || seller.onboarding?.signatoryName || "Cikka Seller"} - ${pickupCity || pickupPincode}`,
      contactName: seller.onboarding?.signatoryName || seller.businessName || "Seller",
      phone: seller.phone || "",
      email: seller.email || "",
      address: pickupAddressLine,
      city: pickupCity || pickupState || "India",
      state: pickupState || inferIndianStateFromPincode(pickupPincode, pickupCity),
      pincode: pickupPincode,
    });
    if (created.status === "success" && created.warehouseId) {
      resolvedWarehouseId = created.warehouseId;
    }
  }

  // 3. Fallback to any matching-pincode or first active Shipway warehouse so warehouse_id is always valid in Shipway
  let matchedExactPin = Boolean(resolvedWarehouseId);
  if (!resolvedWarehouseId && liveWarehouses.length > 0) {
    const pinMatch = liveWarehouses.find(
      (w: any) => String(w.pincode || w.pin_code || w.zipcode || "").trim() === pickupPincode
    );
    const chosen = pinMatch || liveWarehouses[0];
    if (chosen?.warehouse_id || chosen?.id) {
      resolvedWarehouseId = String(chosen.warehouse_id || chosen.id);
      matchedExactPin = Boolean(pinMatch);
    }
  }

  // 4. Cache warehouseId ONLY when it matches the seller's actual pickupPincode (so adding the matching warehouse in Shipway takes effect immediately)
  if (resolvedWarehouseId && matchedExactPin && seller.onboarding) {
    await prisma.sellerOnboarding
      .update({
        where: { sellerId: seller.id },
        data: {
          pickupAddress: {
            ...pickup,
            shipwayWarehouseId: resolvedWarehouseId,
            shipwayWarehousePincode: pickupPincode,
          },
        },
      })
      .catch(() => {});
  }

  return {
    warehouseId: resolvedWarehouseId,
    pickupPincode,
    pickupCity,
    pickupState,
    pickupAddressLine,
  };
}

/**
 * Pickup warehouse for an order: the SKU's own pickup warehouse when the seller set one,
 * otherwise the seller's registered pickup address. The Shipway warehouse id is cached on the product.
 */
export async function ensureOrderShipwayWarehouse(order: { id: string; sellerId: string }): Promise<ResolvedSellerWarehouse> {
  const item = await prisma.orderItem
    .findFirst({ where: { orderId: order.id }, select: { product: { select: { id: true, pickupAddress: true } } } })
    .catch(() => null);
  const product = item?.product;
  const pickup = (product?.pickupAddress as Record<string, any> | null) || null;
  if (!product || !pickup?.pincode) return ensureSellerShipwayWarehouse(order.sellerId);

  const pickupPincode = String(pickup.pincode).replace(/\D/g, "").slice(0, 6);
  const pickupCity = String(pickup.city || "").trim();
  const pickupState = String(pickup.state || "").trim() || inferIndianStateFromPincode(pickupPincode, pickupCity);
  const pickupAddressLine = String(pickup.line1 || "").trim();
  const base = { pickupPincode, pickupCity, pickupState, pickupAddressLine };

  if (pickup.shipwayWarehouseId && pickup.shipwayWarehousePincode === pickupPincode) {
    return { ...base, warehouseId: String(pickup.shipwayWarehouseId) };
  }

  const seller = await prisma.seller.findUnique({ where: { id: order.sellerId }, include: { onboarding: true } });
  let warehouseId: string | undefined;
  try {
    const existing = await shipwayService.getWarehouses();
    const match = (existing.warehouses || []).find((w: any) => {
      const wPin = String(w.pincode || w.pin_code || w.zipcode || "").trim();
      const wAddr = String(w.address || w.address_1 || "").toLowerCase();
      return wPin === pickupPincode && wAddr.includes(pickupAddressLine.toLowerCase().slice(0, 10));
    });
    if (match?.warehouse_id || match?.id) warehouseId = String(match.warehouse_id || match.id);
  } catch {
    // fall through to create
  }
  if (!warehouseId) {
    const created = await shipwayService.createWarehouse({
      name: `${seller?.businessName || "Cikka Seller"} - ${pickupCity || pickupPincode}`,
      contactName: seller?.onboarding?.signatoryName || seller?.businessName || "Seller",
      phone: seller?.phone || "",
      email: seller?.email || "",
      address: pickupAddressLine,
      city: pickupCity || pickupState || "India",
      state: pickupState,
      pincode: pickupPincode,
    });
    if (created.status === "success" && created.warehouseId) warehouseId = created.warehouseId;
  }
  if (warehouseId) {
    await prisma.product
      .update({
        where: { id: product.id },
        data: { pickupAddress: { ...pickup, shipwayWarehouseId: warehouseId, shipwayWarehousePincode: pickupPincode } },
      })
      .catch(() => {});
  }
  return { ...base, warehouseId };
}

export interface ResolvedDeliveryAddress {
  addressId?: string;
  customerName: string;
  customerPhone: string;
  customerEmail: string;
  deliveryAddress: string;
  city: string;
  state: string;
  pincode: string;
}

/**
 * Fetches the user's real selected delivery address from `UserAddress` (by `addressId`
 * or default address for `userId`), merged with any explicit checkout payload overrides.
 */
export async function resolveUserDeliveryAddress(
  userId: string | null | undefined,
  body: Record<string, any> = {}
): Promise<ResolvedDeliveryAddress> {
  const requestedAddressId = body.addressId || body.selectedAddressId;

  const [dbAddress, dbUser] = await Promise.all([
    userId
      ? prisma.userAddress
          .findFirst({
            where: requestedAddressId
              ? { id: String(requestedAddressId), userId }
              : { userId },
            orderBy: [{ isDefault: "desc" }, { updatedAt: "desc" }],
          })
          .catch(() => null)
      : Promise.resolve(null),
    userId
      ? prisma.user
          .findUnique({
            where: { id: userId },
            select: { name: true, phone: true, email: true },
          })
          .catch(() => null)
      : Promise.resolve(null),
  ]);

  const pincode = String(body.pincode || dbAddress?.pincode || "").replace(/\D/g, "").slice(0, 6);
  const city = String(body.city || dbAddress?.city || "").trim();
  const state =
    String(body.state || dbAddress?.state || "").trim() ||
    (pincode ? inferIndianStateFromPincode(pincode, city) : "");

  const formattedDbAddr = dbAddress
    ? [
        dbAddress.houseNo,
        dbAddress.street,
        dbAddress.landmark ? `Near ${dbAddress.landmark}` : "",
        city || dbAddress.city,
        state || dbAddress.state,
        pincode || dbAddress.pincode,
      ]
        .filter(Boolean)
        .join(", ")
    : "";

  const deliveryAddress = String(body.delivery_address || body.shippingAddress || formattedDbAddr || "").trim();
  const customerName = String(body.customer_name || dbAddress?.name || dbUser?.name || "Customer").trim();
  const customerPhone = String(body.customer_phone || dbAddress?.phone || dbUser?.phone || "").trim();
  const customerEmail = String(body.customer_email || dbUser?.email || "").trim();

  return {
    addressId: dbAddress?.id,
    customerName,
    customerPhone,
    customerEmail,
    deliveryAddress,
    city,
    state,
    pincode,
  };
}
