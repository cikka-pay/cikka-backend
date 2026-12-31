import { Request, Response } from "express";
import { asyncHandler } from "../utils/asyncHandler";
import { prisma } from "../config/prisma";
import {
  DEFAULT_CATEGORY_STRIPE_THEMES,
  ensureMallBrandingSeeded,
  getActiveScheduledBanners,
} from "../services/mallBranding.service";

export const getLiveMallBranding = asyncHandler(async (_req: Request, res: Response) => {
  const [banners, branding] = await Promise.all([
    getActiveScheduledBanners(new Date()),
    ensureMallBrandingSeeded(),
  ]);

  const featuredIds = Array.isArray(branding.featuredBeautyProductIds)
    ? (branding.featuredBeautyProductIds as string[])
    : [];

  const featuredBeautyProducts =
    featuredIds.length > 0
      ? await prisma.product.findMany({
          where: { id: { in: featuredIds }, status: "ACTIVE" },
          select: {
            id: true,
            name: true,
            brandName: true,
            category: true,
            price: true,
            mrp: true,
            imageUrls: true,
            seller: { select: { businessName: true, isSpecialSeller: true } },
          },
        })
      : [];

  res.json({
    success: true,
    banners,
    branding: {
      mallBgColor: branding.mallBgColor,
      headerBgColor: branding.headerBgColor,
      categoryThemes: branding.categoryThemes || DEFAULT_CATEGORY_STRIPE_THEMES,
      featuredBeautyProductIds: featuredIds,
      beautySectionTitle: branding.beautySectionTitle,
      beautySectionSubtitle: branding.beautySectionSubtitle,
      updatedAt: branding.updatedAt,
    },
    featuredBeautyProducts,
  });
});

export const trackBannerEvent = asyncHandler(async (req: Request, res: Response) => {
  const id = String(req.params.id);
  const type = req.body?.type === "click" ? "click" : "impression";

  const updated = await prisma.mallBanner.update({
    where: { id },
    data: type === "click" ? { clicks: { increment: 1 } } : { impressions: { increment: 1 } },
    select: { id: true, impressions: true, clicks: true },
  });

  res.json({ success: true, banner: updated });
});

export const listAdminBanners = asyncHandler(async (_req: Request, res: Response) => {
  await ensureMallBrandingSeeded();
  const banners = await prisma.mallBanner.findMany({
    orderBy: [{ priority: "desc" }, { updatedAt: "desc" }],
  });
  res.json({ success: true, banners });
});

export const createAdminBanner = asyncHandler(async (req: Request, res: Response) => {
  const data = req.body;
  const banner = await prisma.mallBanner.create({
    data: {
      title: data.title,
      eyebrow: data.eyebrow || "",
      titleAccent: data.titleAccent || "",
      subtitle: data.subtitle || "",
      badgeText: data.badgeText || "",
      ctaText: data.ctaText || "Shop Now →",
      imageUrl: data.imageUrl || "",
      animationPreset: data.animationPreset || "none",
      gradientColors: Array.isArray(data.gradientColors) && data.gradientColors.length >= 2
        ? data.gradientColors
        : ["#1C0B35", "#0A0315"],
      accentColor: data.accentColor || "#EAB308",
      ctaBgColor: data.ctaBgColor || "#EAB308",
      ctaTextColor: data.ctaTextColor || "#000000",
      badgeBorderColor: data.badgeBorderColor || "rgba(234, 179, 8, 0.45)",
      badgeTextColor: data.badgeTextColor || "#EAB308",
      targetCategory: data.targetCategory || "all",
      festivalTag: data.festivalTag || "Default",
      startDate: data.startDate ? new Date(data.startDate) : null,
      endDate: data.endDate ? new Date(data.endDate) : null,
      priority: typeof data.priority === "number" ? data.priority : 50,
      isActive: typeof data.isActive === "boolean" ? data.isActive : true,
      isDefault: typeof data.isDefault === "boolean" ? data.isDefault : false,
    },
  });
  res.status(201).json({ success: true, banner });
});

export const updateAdminBanner = asyncHandler(async (req: Request, res: Response) => {
  const id = String(req.params.id);
  const data = req.body;

  const updatePayload: Record<string, any> = {};
  const directFields = [
    "title",
    "eyebrow",
    "titleAccent",
    "subtitle",
    "badgeText",
    "ctaText",
    "imageUrl",
    "animationPreset",
    "gradientColors",
    "accentColor",
    "ctaBgColor",
    "ctaTextColor",
    "badgeBorderColor",
    "badgeTextColor",
    "targetCategory",
    "festivalTag",
    "priority",
    "isActive",
    "isDefault",
  ];
  for (const field of directFields) {
    if (data[field] !== undefined) updatePayload[field] = data[field];
  }
  if (data.startDate !== undefined) {
    updatePayload.startDate = data.startDate ? new Date(data.startDate) : null;
  }
  if (data.endDate !== undefined) {
    updatePayload.endDate = data.endDate ? new Date(data.endDate) : null;
  }

  const banner = await prisma.mallBanner.update({
    where: { id },
    data: updatePayload,
  });
  res.json({ success: true, banner });
});

export const deleteAdminBanner = asyncHandler(async (req: Request, res: Response) => {
  const id = String(req.params.id);
  await prisma.mallBanner.delete({ where: { id } });
  res.json({ success: true, deletedId: id });
});

export const getAdminBrandingConfig = asyncHandler(async (_req: Request, res: Response) => {
  const branding = await ensureMallBrandingSeeded();
  res.json({ success: true, branding });
});

export const updateAdminBrandingConfig = asyncHandler(async (req: Request, res: Response) => {
  await ensureMallBrandingSeeded();
  const data = req.body;
  const branding = await prisma.mallBrandingConfig.update({
    where: { id: "default" },
    data: {
      ...(data.mallBgColor !== undefined ? { mallBgColor: data.mallBgColor } : {}),
      ...(data.headerBgColor !== undefined ? { headerBgColor: data.headerBgColor } : {}),
      ...(data.categoryThemes !== undefined ? { categoryThemes: data.categoryThemes } : {}),
      ...(data.featuredBeautyProductIds !== undefined
        ? { featuredBeautyProductIds: data.featuredBeautyProductIds }
        : {}),
      ...(data.beautySectionTitle !== undefined
        ? { beautySectionTitle: data.beautySectionTitle }
        : {}),
      ...(data.beautySectionSubtitle !== undefined
        ? { beautySectionSubtitle: data.beautySectionSubtitle }
        : {}),
      updatedBy: req.admin?.email || "admin",
    },
  });
  res.json({ success: true, branding });
});

export const listBeautyProductsForBranding = asyncHandler(async (_req: Request, res: Response) => {
  const products = await prisma.product.findMany({
    where: {
      OR: [
        { category: { contains: "Cosmetic", mode: "insensitive" } },
        { category: { contains: "Beauty", mode: "insensitive" } },
        { category: { contains: "Skin", mode: "insensitive" } },
        { category: { contains: "Perfume", mode: "insensitive" } },
      ],
    },
    orderBy: { createdAt: "desc" },
    take: 60,
    select: {
      id: true,
      name: true,
      brandName: true,
      category: true,
      price: true,
      mrp: true,
      status: true,
      imageUrls: true,
      seller: { select: { businessName: true, isSpecialSeller: true } },
    },
  });
  res.json({ success: true, products });
});
