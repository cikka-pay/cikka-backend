import { Request, Response } from "express";
import { asyncHandler } from "../utils/asyncHandler";
import { prisma } from "../config/prisma";
import { SETTLEMENT_CYCLE_MAP } from "../utils/enumMaps";
import { generateApplicationId } from "../services/auth.service";
import { ensureSellerShipwayWarehouse } from "../services/shipwayWarehouse.service";

export const getProfile = asyncHandler(async (req: Request, res: Response) => {
  const sellerId = req.seller!.id;
  const seller = await prisma.seller.findUnique({
    where: { id: sellerId },
    include: {
      onboarding: true,
      commissionConfig: true,
      agreementConfig: true,
    },
  });

  if (!seller) {
    res.status(404).json({ error: "Seller profile not found" });
    return;
  }

  // Auto-initialize commission structure if missing
  let commissionConfig = seller.commissionConfig;
  if (!commissionConfig && seller.onboarding) {
    let categories: string[] = [];
    if (seller.onboarding.productCategories) {
      if (Array.isArray(seller.onboarding.productCategories)) {
        categories = seller.onboarding.productCategories as string[];
      } else if (typeof seller.onboarding.productCategories === "string") {
        try {
          categories = JSON.parse(seller.onboarding.productCategories);
        } catch {
          categories = [seller.onboarding.productCategories];
        }
      }
    }
    if (categories.length === 0 && seller.onboarding.businessCategory) {
      categories = [seller.onboarding.businessCategory];
    }
    if (categories.length === 0) {
      categories = ["Fashion"];
    }

    const categoryCommissionsObj: Record<string, number> = {};
    const defaultRates: Record<string, number> = {
      Fashion: 12.5,
      Cosmetics: 10.0,
      Electronics: 8.0,
      Jewelry: 15.0,
      "Home & Living": 11.0,
      Footwear: 13.0,
    };
    categories.forEach((cat) => {
      categoryCommissionsObj[cat] = defaultRates[cat] || 12.0;
    });

    try {
      commissionConfig = await prisma.sellerCommissionConfig.create({
        data: {
          sellerId,
          flatOrderFee: 15.00,
          categoryCommissions: categoryCommissionsObj,
          settlementCycle: seller.onboarding.settlementCycle || "T_PLUS_7",
          notes: `Auto-initialized commission structure for ${seller.businessName || seller.onboarding.businessName || 'Seller'}`,
        },
      });
    } catch {
      // Fallback if concurrent creation occurs
    }
  } else if (commissionConfig && commissionConfig.categoryCommissions && typeof commissionConfig.categoryCommissions === "object") {
    let categories: string[] = [];
    if (seller.onboarding?.productCategories) {
      if (Array.isArray(seller.onboarding.productCategories)) {
        categories = seller.onboarding.productCategories as string[];
      } else if (typeof seller.onboarding.productCategories === "string") {
        try {
          categories = JSON.parse(seller.onboarding.productCategories);
        } catch {
          categories = [seller.onboarding.productCategories];
        }
      }
    }
    if (categories.length === 0 && seller.onboarding?.businessCategory) {
      categories = [seller.onboarding.businessCategory];
    }
    const defaultRates: Record<string, number> = {
      Fashion: 12.5,
      Cosmetics: 10.0,
      Electronics: 8.0,
      Jewelry: 15.0,
      "Home & Living": 11.0,
      Footwear: 13.0,
    };
    const existing = commissionConfig.categoryCommissions as Record<string, number>;
    let missingFound = false;
    categories.forEach((cat) => {
      if (existing[cat] === undefined) {
        existing[cat] = defaultRates[cat] || 12.0;
        missingFound = true;
      }
    });
    if (missingFound) {
      try {
        commissionConfig = await prisma.sellerCommissionConfig.update({
          where: { sellerId },
          data: { categoryCommissions: existing },
        });
      } catch {}
    }
  }

  // Ensure unique CKA029XXX format Cikka ID exists
  let cikkaId = seller.onboarding?.applicationId;
  if (!cikkaId || !cikkaId.startsWith("CKA029")) {
    cikkaId = generateApplicationId();
    if (seller.onboarding) {
      await prisma.sellerOnboarding.update({
        where: { sellerId: seller.id },
        data: { applicationId: cikkaId },
      }).catch(() => {});
      seller.onboarding.applicationId = cikkaId;
    }
  }

  res.json({
    id: seller.id,
    cikkaId,
    applicationId: cikkaId,
    businessName: seller.businessName || seller.onboarding?.businessName || "",
    logoUrl: seller.onboarding?.logoUrl || null,
    email: seller.email,
    phone: seller.phone,
    onboardingStatus: seller.onboardingStatus,
    kycVerified: seller.kycVerified,
    role: req.seller?.role || "ADMIN",
    isTeamMember: Boolean(req.seller?.teamMemberId),
    teamMemberId: req.seller?.teamMemberId,
    onboarding: seller.onboarding,
    commissionConfig: commissionConfig || seller.commissionConfig,
    agreementConfig: seller.agreementConfig,
    warningCount: seller.warningCount || 0,
    isSuspended: seller.isSuspended || false,
    suspendedAt: seller.suspendedAt || null,
    suspensionReason: seller.suspensionReason || null,
  });
});

export const getSettings = asyncHandler(async (req: Request, res: Response) => {
  const sellerId = req.seller!.id;
  let settings = await prisma.sellerSettings.findUnique({
    where: { sellerId },
  });

  if (!settings) {
    settings = await prisma.sellerSettings.create({
      data: { sellerId },
    });
  }

  res.json(settings);
});

export const updateSettings = asyncHandler(async (req: Request, res: Response) => {
  const sellerId = req.seller!.id;
  const {
    notifyLowStock,
    notifyNewOrder,
    notifySettlement,
    settlementCycle,
    returnPolicy,
    fulfillmentType,
    lowStockDefault,
  } = req.body;

  const cycleEnum = settlementCycle
    ? (SETTLEMENT_CYCLE_MAP[settlementCycle] ?? settlementCycle)
    : undefined;

  const updated = await prisma.sellerSettings.upsert({
    where: { sellerId },
    update: {
      notifyLowStock,
      notifyNewOrder,
      notifySettlement,
      settlementCycle: cycleEnum,
      returnPolicy,
      fulfillmentType,
      lowStockDefault,
    },
    create: {
      sellerId,
      notifyLowStock,
      notifyNewOrder,
      notifySettlement,
      settlementCycle: cycleEnum,
      returnPolicy,
      fulfillmentType,
      lowStockDefault,
    },
  });

  if (cycleEnum) {
    try {
      await prisma.sellerOnboarding.updateMany({
        where: { sellerId },
        data: { settlementCycle: cycleEnum as any },
      });
      await prisma.sellerCommissionConfig.updateMany({
        where: { sellerId },
        data: { settlementCycle: cycleEnum as any },
      });
    } catch (e) {
      console.error('Failed to sync settlementCycle across tables:', e);
    }
  }

  res.json(updated);
});

export const updateProfile = asyncHandler(async (req: Request, res: Response) => {
  const sellerId = req.seller!.id;
  const {
    brandName,
    businessName,
    category,
    businessCategory,
    brandDesc,
    description,
    contactName,
    signatoryName,
    contactEmail,
    signatoryEmail,
    contactPhone,
    signatoryMobile,
    businessAddr,
    websiteUrl,
    website,
    instaHandle,
    otherSocial,
    logoUrl,
  } = req.body;

  const resolvedName = brandName || businessName;
  const resolvedCat = category || businessCategory;
  const resolvedDesc = brandDesc !== undefined ? brandDesc : description;
  const resolvedSignatory = contactName || signatoryName;
  const resolvedEmail = contactEmail || signatoryEmail;
  const resolvedPhone = contactPhone || signatoryMobile;
  const resolvedWebsite = websiteUrl !== undefined ? websiteUrl : website;

  // 1. Update Seller record
  const sellerUpdateData: any = {};
  if (resolvedName) sellerUpdateData.businessName = resolvedName;
  if (resolvedEmail) sellerUpdateData.email = resolvedEmail;
  if (resolvedPhone) sellerUpdateData.phone = resolvedPhone;

  if (Object.keys(sellerUpdateData).length > 0) {
    await prisma.seller.update({
      where: { id: sellerId },
      data: sellerUpdateData,
    });
  }

  // 2. Upsert SellerOnboarding record
  const existingOnboarding = await prisma.sellerOnboarding.findUnique({
    where: { sellerId },
  });

  let pickupAddressData = existingOnboarding?.pickupAddress
    ? (existingOnboarding.pickupAddress as any)
    : {};

  if (businessAddr !== undefined) {
    if (typeof pickupAddressData === 'object' && pickupAddressData !== null) {
      pickupAddressData = { ...pickupAddressData, line1: businessAddr };
    } else {
      pickupAddressData = { line1: businessAddr };
    }
  }

  const onboardingUpdateData: any = {};
  if (resolvedName !== undefined) onboardingUpdateData.businessName = resolvedName;
  if (resolvedCat !== undefined) onboardingUpdateData.businessCategory = resolvedCat;
  if (resolvedDesc !== undefined) onboardingUpdateData.description = resolvedDesc;
  if (resolvedSignatory !== undefined) onboardingUpdateData.signatoryName = resolvedSignatory;
  if (resolvedEmail !== undefined) onboardingUpdateData.signatoryEmail = resolvedEmail;
  if (resolvedPhone !== undefined) onboardingUpdateData.signatoryMobile = resolvedPhone;
  if (resolvedWebsite !== undefined) onboardingUpdateData.website = resolvedWebsite;
  if (businessAddr !== undefined) onboardingUpdateData.pickupAddress = pickupAddressData;
  if (logoUrl !== undefined) onboardingUpdateData.logoUrl = logoUrl;

  const onboarding = await prisma.sellerOnboarding.upsert({
    where: { sellerId },
    update: onboardingUpdateData,
    create: {
      sellerId,
      ...onboardingUpdateData,
    },
  });

  if (businessAddr !== undefined) {
    ensureSellerShipwayWarehouse(sellerId).catch((err) => {
      console.warn(`[Shipway Warehouse Sync Notice] Seller #${sellerId}:`, err?.message || err);
    });
  }

  const updatedSeller = await prisma.seller.findUnique({
    where: { id: sellerId },
    include: {
      onboarding: true,
    },
  });

  res.json({
    message: "Profile updated successfully",
    seller: updatedSeller,
    onboarding,
  });
});

/**
 * Admin cleanup of legacy strikes. The automatic strike / suspension cron was removed (flag 75), so these only ever
 * REDUCE a seller's warning count (and lift a suspension once it is below 3).
 */
export const decrementWarning = asyncHandler(async (req: Request, res: Response) => {
  const sellerId = (req.body.sellerId as string) || req.seller!.id;
  const seller = await prisma.seller.findUnique({ where: { id: sellerId } });
  if (!seller) {
    res.status(404).json({ success: false, error: "Seller not found" });
    return;
  }
  const newCount = Math.max(0, (seller.warningCount || 0) - 1);
  const updatedSeller = await prisma.seller.update({
    where: { id: sellerId },
    data: {
      warningCount: newCount,
      isSuspended: newCount >= 3,
      suspendedAt: newCount >= 3 ? seller.suspendedAt : null,
      suspensionReason: newCount >= 3 ? seller.suspensionReason : null,
    },
  });
  res.json({
    success: true,
    message: "Seller warning count decremented successfully (vice-versa adjustment)",
    seller: updatedSeller,
  });
});

export const resetWarnings = asyncHandler(async (req: Request, res: Response) => {
  const sellerId = (req.body.sellerId as string) || req.seller!.id;
  const updatedSeller = await prisma.seller.update({
    where: { id: sellerId },
    data: { warningCount: 0, isSuspended: false, suspendedAt: null, suspensionReason: null },
  });
  res.json({
    success: true,
    message: "All seller warnings reset to 0/3 clean standing",
    seller: updatedSeller,
  });
});


