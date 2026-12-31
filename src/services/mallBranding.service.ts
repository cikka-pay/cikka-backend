import { prisma } from "../config/prisma";

export interface CategoryStripeThemeDto {
  bannerGradient: string[];
  titleColor: string;
  festColor: string;
  subtitleColor: string;
  heroBadgeBg: string;
  cardStripBg: string;
  festName: string;
  discountTag: string;
  bgGradient: string[];
  cardBg: string;
  cardBorder: string;
  accentColor: string;
  productsBg: string;
}

export const DEFAULT_CATEGORY_STRIPE_THEMES: Record<string, CategoryStripeThemeDto> = {
  beauty: {
    bannerGradient: ["#FCE7F3", "#FBCFE8", "#F9A8D4"],
    titleColor: "#831843",
    festColor: "#9D174D",
    subtitleColor: "#BE185D",
    heroBadgeBg: "#831843",
    cardStripBg: "#9D174D",
    festName: "Beauty",
    discountTag: "Up to 35% Rewards",
    bgGradient: ["#1e0a24", "#0d0414"],
    cardBg: "#1f0d26",
    cardBorder: "rgba(244, 114, 182, 0.25)",
    accentColor: "#f472b6",
    productsBg: "#FCE7F3",
  },
  fashion: {
    bannerGradient: ["#E0EDFE", "#C9DEFF", "#B3D0FE"],
    titleColor: "#1E3A8A",
    festColor: "#1D4ED8",
    subtitleColor: "#2563EB",
    heroBadgeBg: "#1E3A8A",
    cardStripBg: "#1D4ED8",
    festName: "Fashion",
    discountTag: "Up to 65% Rewards",
    bgGradient: ["#0c1533", "#050a1a"],
    cardBg: "#111b3d",
    cardBorder: "rgba(96, 165, 250, 0.25)",
    accentColor: "#60a5fa",
    productsBg: "#DBEAFE",
  },
  bags: {
    bannerGradient: ["#FEF3C7", "#FDE68A", "#FCD34D"],
    titleColor: "#78350F",
    festColor: "#B45309",
    subtitleColor: "#D97706",
    heroBadgeBg: "#78350F",
    cardStripBg: "#B45309",
    festName: "Bags",
    discountTag: "Up to 60% Rewards",
    bgGradient: ["#241506", "#0e0802"],
    cardBg: "#2a1a08",
    cardBorder: "rgba(251, 191, 36, 0.25)",
    accentColor: "#fbbf24",
    productsBg: "#FEF3C7",
  },
  shoeswear: {
    bannerGradient: ["#D1FAE5", "#A7F3D0", "#6EE7B7"],
    titleColor: "#064E3B",
    festColor: "#047857",
    subtitleColor: "#059669",
    heroBadgeBg: "#064E3B",
    cardStripBg: "#047857",
    festName: "Shoes",
    discountTag: "Starting From ₹499",
    bgGradient: ["#072119", "#030f0b"],
    cardBg: "#0c2e23",
    cardBorder: "rgba(52, 211, 153, 0.25)",
    accentColor: "#34d399",
    productsBg: "#D1FAE5",
  },
  perfumes: {
    bannerGradient: ["#F3E8FF", "#E9D5FF", "#D8B4FE"],
    titleColor: "#4C1D95",
    festColor: "#6D28D9",
    subtitleColor: "#7C3AED",
    heroBadgeBg: "#4C1D95",
    cardStripBg: "#6D28D9",
    festName: "Fragrance",
    discountTag: "Up to 45% Rewards",
    bgGradient: ["#1a0930", "#0a0314"],
    cardBg: "#220e3d",
    cardBorder: "rgba(192, 132, 252, 0.25)",
    accentColor: "#c084fc",
    productsBg: "#F3E8FF",
  },
};

export const DEFAULT_SEED_BANNERS = [
  {
    title: "Festive Deals & 5X CI Points",
    eyebrow: "Christmas at Cikka",
    titleAccent: "Holiday Magic.",
    subtitle: "Extra 25% Rewards on Holiday Gifting & Beauty",
    badgeText: "✦ FESTIVE HERO",
    ctaText: "Explore Offers →",
    imageUrl: "https://images.unsplash.com/photo-1512909006721-3d6018887383?w=800&q=80",
    animationPreset: "santa-scooter",
    gradientColors: ["#DC2626", "#991B1B"],
    accentColor: "#FDE047",
    ctaBgColor: "#FFFFFF",
    ctaTextColor: "#991B1B",
    badgeBorderColor: "rgba(253, 224, 71, 0.55)",
    badgeTextColor: "#FEF08A",
    targetCategory: "all",
    festivalTag: "Christmas",
    priority: 100,
    isActive: true,
    isDefault: true,
    impressions: 18420,
    clicks: 2340,
  },
  {
    title: "Time is the Rarest Luxury.",
    eyebrow: "Prestige Timepieces",
    titleAccent: "Rarest Luxury.",
    subtitle: "25% Rewards · Ends Sunday",
    badgeText: "✦ PRESTIGE TIMEPIECES",
    ctaText: "Shop Collection →",
    imageUrl: "https://images.unsplash.com/photo-1523275335684-37898b6baf30?w=600&q=75",
    animationPreset: "shimmer",
    gradientColors: ["#3A3C40", "#25272A"],
    accentColor: "#EAB308",
    ctaBgColor: "#EAB308",
    ctaTextColor: "#000000",
    badgeBorderColor: "rgba(234, 179, 8, 0.45)",
    badgeTextColor: "#EAB308",
    targetCategory: "Watch",
    festivalTag: "Default",
    priority: 80,
    isActive: true,
    isDefault: true,
    impressions: 12190,
    clicks: 1410,
  },
  {
    title: "Sensory Elegance. Glow.",
    eyebrow: "Noir Beauty Edit",
    titleAccent: "Glow.",
    subtitle: "Free Gift with purchase · Up to 35% Rewards",
    badgeText: "◇ NOIR BEAUTY",
    ctaText: "Explore Beauty →",
    imageUrl: "https://images.unsplash.com/photo-1592945403244-b3fbafd7f539?w=600&q=75",
    animationPreset: "shimmer",
    gradientColors: ["#2C051D", "#0F020A"],
    accentColor: "#F472B6",
    ctaBgColor: "#F472B6",
    ctaTextColor: "#0F020A",
    badgeBorderColor: "rgba(244, 114, 182, 0.5)",
    badgeTextColor: "#F472B6",
    targetCategory: "Cosmetic",
    festivalTag: "Beauty",
    priority: 75,
    isActive: true,
    isDefault: false,
    impressions: 9840,
    clicks: 1280,
  },
  {
    title: "Just Do It. Limited Drop",
    eyebrow: "Sneakerhead Drop",
    titleAccent: "Do It.",
    subtitle: "Only 48 left · 5X CI Points",
    badgeText: "♦ LIMITED DROP",
    ctaText: "Grab the Drop →",
    imageUrl: "https://images.unsplash.com/photo-1542291026-7eec264c27ff?w=600&q=75",
    animationPreset: "none",
    gradientColors: ["#3A0404", "#150101"],
    accentColor: "#EF4444",
    ctaBgColor: "#EF4444",
    ctaTextColor: "#FFFFFF",
    badgeBorderColor: "rgba(239, 68, 68, 0.5)",
    badgeTextColor: "#EF4444",
    targetCategory: "Shoeswear",
    festivalTag: "Sale",
    priority: 60,
    isActive: true,
    isDefault: false,
    impressions: 8420,
    clicks: 940,
  },
  {
    title: "Curated Trends. Elevate.",
    eyebrow: "Luxury Fashion Edit",
    titleAccent: "Elevate.",
    subtitle: "Exclusive access for Cikka members",
    badgeText: "✦ LUXURY EDIT",
    ctaText: "Discover Collection →",
    imageUrl: "https://images.unsplash.com/photo-1507679799987-c73779587ccf?w=600&q=75",
    animationPreset: "none",
    gradientColors: ["#1C0B35", "#0A0315"],
    accentColor: "#A78BFA",
    ctaBgColor: "#A78BFA",
    ctaTextColor: "#0A0315",
    badgeBorderColor: "rgba(167, 139, 250, 0.5)",
    badgeTextColor: "#A78BFA",
    targetCategory: "Fashion",
    festivalTag: "Default",
    priority: 50,
    isActive: true,
    isDefault: false,
    impressions: 7105,
    clicks: 790,
  },
];

export async function ensureMallBrandingSeeded() {
  const bannerCount = await prisma.mallBanner.count();
  if (bannerCount === 0) {
    await prisma.mallBanner.createMany({ data: DEFAULT_SEED_BANNERS });
  }

  let config = await prisma.mallBrandingConfig.findUnique({ where: { id: "default" } });
  if (!config) {
    config = await prisma.mallBrandingConfig.create({
      data: {
        id: "default",
        mallBgColor: "#F8F9FA",
        headerBgColor: "#FFFFFF",
        categoryThemes: DEFAULT_CATEGORY_STRIPE_THEMES as any,
        featuredBeautyProductIds: [],
        beautySectionTitle: "Beauty",
        beautySectionSubtitle: "Up to 35% Rewards",
        updatedBy: "system-seed",
      },
    });
  }
  return config;
}

export async function getActiveScheduledBanners(now = new Date()) {
  await ensureMallBrandingSeeded();
  const active = await prisma.mallBanner.findMany({
    where: {
      isActive: true,
      AND: [
        { OR: [{ startDate: null }, { startDate: { lte: now } }] },
        { OR: [{ endDate: null }, { endDate: { gte: now } }] },
      ],
    },
    orderBy: [{ priority: "desc" }, { updatedAt: "desc" }],
  });

  if (active.length > 0) return active;

  // Fallback to default banners if all scheduled banners are outside date window
  return prisma.mallBanner.findMany({
    where: { isDefault: true },
    orderBy: [{ priority: "desc" }, { updatedAt: "desc" }],
  });
}

