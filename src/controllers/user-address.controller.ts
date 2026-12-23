import { Request, Response } from "express";
import { prisma } from "../config/prisma";
import { asyncHandler } from "../utils/asyncHandler";
import { onProfileChanged } from "../services/profileCompletion.service";
import { inferIndianStateFromPincode } from "../services/shipway.service";

/** State from the pincode when we can tell; otherwise what was stored/sent (never a hard-coded default). */
function resolveState(pincode: unknown, stored: unknown, city?: unknown): string {
  const derived = inferIndianStateFromPincode(String(pincode || ""), String(city || ""));
  if (derived && derived !== "India") return derived;
  return String(stored || "").trim();
}

/**
 * Helper to format full address string
 */
function formatFullAddress(addr: any): string {
  if (!addr) return "";
  const parts = [
    addr.houseNo,
    addr.street,
    addr.landmark ? `Near ${addr.landmark}` : "",
    addr.city,
    addr.state,
    addr.pincode ? `– ${addr.pincode}` : "",
  ].filter(Boolean);
  return parts.join(", ");
}

/**
 * Ownership scope for the authenticated user: rows linked by userId, plus legacy rows
 * saved by phone before userId existed — using the phone from the user's DB record,
 * never a phone/userId supplied in the request.
 */
async function ownerScope(req: Request): Promise<{ userId: string; phone: string | null; where: any }> {
  const userId = req.user!.id;
  const user = await prisma.user.findUnique({ where: { id: userId }, select: { phone: true } });
  const phone = user?.phone || null;
  const where = phone ? { OR: [{ userId }, { userId: null, phone }] } : { userId };
  return { userId, phone, where };
}

/**
 * GET /api/user/addresses
 * GET /api/user/address
 * Fetch all saved delivery addresses for the user
 */
export const getUserAddress = asyncHandler(async (req: Request, res: Response) => {
  const { where: whereClause } = await ownerScope(req);

  const rawAddresses = await prisma.userAddress.findMany({
    where: whereClause,
    orderBy: [{ isDefault: "desc" }, { updatedAt: "desc" }],
  });

  const formattedAddresses = rawAddresses.map((a) => ({
    id: a.id,
    name: a.name,
    phone: a.phone,
    houseNo: a.houseNo || "",
    street: a.street || "",
    landmark: a.landmark || "",
    city: a.city,
    state: resolveState(a.pincode, a.state, a.city),
    pincode: a.pincode,
    fullAddr: formatFullAddress({ ...a, state: resolveState(a.pincode, a.state, a.city) }),
    isDefault: a.isDefault,
  }));

  const primary = formattedAddresses.find((a) => a.isDefault) || formattedAddresses[0] || null;

  res.status(200).json({
    success: true,
    addresses: formattedAddresses,
    address: primary,
  });
});

/**
 * POST /api/user/addresses
 * POST /api/user/address
 * Create or update a saved delivery address
 */
export const saveUserAddress = asyncHandler(async (req: Request, res: Response) => {
  const {
    id,
    name,
    phone: bodyPhone,
    houseNo,
    street,
    landmark,
    city = "",
    state: bodyState = "",
    pincode,
    isDefault = true,
  } = req.body;

  const state = resolveState(pincode, bodyState, city);
  const scope = await ownerScope(req);
  const phone = String(bodyPhone || scope.phone || "");

  if (!name || !pincode) {
    res.status(400).json({
      success: false,
      error: "name and pincode are required",
    });
    return;
  }

  // If setting this address as default, unset previous defaults
  if (isDefault) {
    await prisma.userAddress.updateMany({
      where: scope.where,
      data: { isDefault: false },
    });
  }

  let record: any;
  if (id && !id.startsWith("addr_local_")) {
    const owned = await prisma.userAddress.findFirst({ where: { AND: [{ id }, scope.where] }, select: { id: true } });
    if (!owned) {
      res.status(404).json({ success: false, error: "Address not found" });
      return;
    }
    record = await prisma.userAddress.update({
      where: { id },
      data: {
        userId: scope.userId,
        name,
        phone,
        houseNo: houseNo || "",
        street: street || "",
        landmark: landmark || "",
        city,
        state,
        pincode,
        isDefault: Boolean(isDefault),
      },
    });
  } else {
    record = await prisma.userAddress.create({
      data: {
        userId: scope.userId,
        name,
        phone,
        houseNo: houseNo || "",
        street: street || "",
        landmark: landmark || "",
        city,
        state,
        pincode,
        isDefault: Boolean(isDefault),
      },
    });
  }

  const fullAddr = formatFullAddress(record);

  // An address is one of the complete-profile items — re-check (may unlock the joiner bonus).
  await onProfileChanged(scope.userId).catch((e: any) => console.error(`[Profile] re-check failed: ${e?.message}`));

  res.status(201).json({
    success: true,
    message: "Delivery address saved successfully",
    address: {
      id: record.id,
      name: record.name,
      phone: record.phone,
      houseNo: record.houseNo,
      street: record.street,
      landmark: record.landmark,
      city: record.city,
      state: record.state,
      pincode: record.pincode,
      fullAddr,
      isDefault: record.isDefault,
    },
  });
});

/**
 * DELETE /api/user/addresses/:id
 * Delete a delivery address
 */
export const deleteUserAddress = asyncHandler(async (req: Request, res: Response) => {
  const { id } = req.params;
  const scope = await ownerScope(req);

  const result = await prisma.userAddress.deleteMany({
    where: { AND: [{ id }, scope.where] },
  });
  if (result.count === 0) {
    res.status(404).json({ success: false, error: "Address not found" });
    return;
  }

  res.status(200).json({
    success: true,
    message: "Address deleted successfully",
  });
});
