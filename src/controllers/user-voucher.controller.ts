import { Request, Response } from "express";
import { prisma } from "../config/prisma";
import { asyncHandler } from "../utils/asyncHandler";

export const listUserVouchers = asyncHandler(async (req: Request, res: Response) => {
  const authUserId = req.user?.id;
  if (!authUserId) {
    res.status(401).json({ success: false, error: "Authentication required" });
    return;
  }

  // Vouchers are only ever listed for the authenticated user (never by a phone number in the query)
  const dbVouchers: any[] = await prisma.userVoucher.findMany({
    where: { userId: authUserId },
    orderBy: { createdAt: "desc" },
  });

  // Reward Store policy: coupons never expire — normalize validTill & legacy EXPIRED rows.
  // Compute real-time global serial number across all Cikka users based on issuance order.
  const vouchers = await Promise.all(
    dbVouchers.map(async (v) => {
      const globalSerialNumber = v.createdAt
        ? await prisma.userVoucher.count({
            where: {
              OR: [
                { createdAt: { lt: v.createdAt } },
                { createdAt: v.createdAt, id: { lte: v.id } },
              ],
            },
          })
        : undefined;
      return {
        ...v,
        ...(typeof globalSerialNumber === "number" && globalSerialNumber > 0
          ? { globalSerialNumber }
          : {}),
        validTill: null,
        neverExpires: true,
        status: v.status === "EXPIRED" ? "ACTIVE" : v.status,
      };
    })
  );

  // Compute brand groupings
  const brandMap = new Map<string, {
    brandTitle: string;
    brandLogo?: string | null;
    brandCategory?: string | null;
    voucherCount: number;
    activeCount: number;
    totalValue: number;
    activeValue: number;
    vouchers: any[];
  }>();

  let totalActiveCount = 0;
  let totalActiveValue = 0;
  let totalRedeemedCount = 0;

  for (const v of vouchers) {
    const isActive = v.status === "ACTIVE";
    const denom = Number(v.denomination) || 0;

    if (isActive) {
      totalActiveCount++;
      totalActiveValue += denom;
    } else {
      totalRedeemedCount++;
    }

    const key = v.brandTitle || "Brand Voucher";
    if (!brandMap.has(key)) {
      brandMap.set(key, {
        brandTitle: key,
        brandLogo: v.brandLogo,
        brandCategory: v.brandCategory,
        voucherCount: 0,
        activeCount: 0,
        totalValue: 0,
        activeValue: 0,
        vouchers: [],
      });
    }

    const entry = brandMap.get(key)!;
    entry.voucherCount++;
    entry.totalValue += denom;
    if (isActive) {
      entry.activeCount++;
      entry.activeValue += denom;
    }
    entry.vouchers.push(v);
  }

  const brandGroups = Array.from(brandMap.values()).sort((a, b) => b.activeCount - a.activeCount);

  res.status(200).json({
    success: true,
    totalCount: vouchers.length,
    totalActiveCount,
    totalActiveValue,
    totalRedeemedCount,
    vouchers,
    brandGroups,
  });
});

export const getVoucherById = asyncHandler(async (req: Request, res: Response) => {
  const { id } = req.params;
  const voucher = await prisma.userVoucher.findFirst({
    where: {
      userId: req.user!.id,
      OR: [{ id }, { orderReference: id }],
    },
  });

  if (!voucher) {
    res.status(404).json({ success: false, error: "Voucher not found" });
    return;
  }

  res.status(200).json({
    success: true,
    voucher: {
      ...voucher,
      validTill: null,
      neverExpires: true,
      status: voucher.status === "EXPIRED" ? "ACTIVE" : voucher.status,
    },
  });
});

export const updateVoucherStatus = asyncHandler(async (req: Request, res: Response) => {
  const { id } = req.params;
  const { status } = req.body;

  if (!status || !["ACTIVE", "REDEEMED"].includes(status)) {
    res.status(400).json({ success: false, error: "Valid status required: ACTIVE or REDEEMED" });
    return;
  }

  const existing = await prisma.userVoucher.findFirst({ where: { id, userId: req.user!.id } });
  if (!existing) {
    res.status(404).json({ success: false, error: "Voucher not found" });
    return;
  }

  const updated = await prisma.userVoucher.update({
    where: { id },
    data: {
      status: status as any,
      validTill: null,
      redeemedAt: status === "REDEEMED" ? new Date() : null,
    },
  });

  res.status(200).json({
    success: true,
    message: `Voucher marked as ${status}`,
    voucher: {
      ...updated,
      validTill: null,
      neverExpires: true,
    },
  });
});

