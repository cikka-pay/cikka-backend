import { Request, Response } from "express";
import { prisma } from "../config/prisma";
import { razorpayService } from "../services/razorpay.service";
import { asyncHandler } from "../utils/asyncHandler";

/**
 * GET /api/cards/saved
 * Fetch all active saved credit cards for the user, syncing live Razorpay tokens when available.
 */
export const getSavedCardsHandler = asyncHandler(async (req: Request, res: Response) => {
  const userId = (req.query.userId as string) || (req as any).user?.id;
  let cards = userId
    ? await prisma.userSavedCard.findMany({
        where: { userId, status: "ACTIVE" },
        orderBy: [{ isDefault: "desc" }, { createdAt: "desc" }],
      })
    : [];

  let customerId: string | null =
    cards.find((c) => c.razorpayCustomerId && c.razorpayCustomerId.startsWith("cust_"))?.razorpayCustomerId || null;

  if (userId && !customerId) {
    const user = await prisma.user
      .findUnique({ where: { id: userId }, select: { name: true, email: true, phone: true } })
      .catch(() => null);
    if (user) {
      customerId = await razorpayService.ensureCustomer({
        name: user.name,
        email: user.email,
        contact: user.phone,
      });
    }
  }

  // Sync any live Razorpay card tokens for this customer into UserSavedCard
  if (userId && customerId) {
    const tokens = await razorpayService.fetchCustomerTokens(customerId);
    for (const tok of tokens) {
      if (!tok?.id || !tok?.card?.last4) continue;
      const tokenId = String(tok.id);
      const cardMeta = tok.card;
      const alreadyExists = cards.some((c) => c.razorpayTokenId === tokenId);
      if (!alreadyExists) {
        await prisma.userSavedCard
          .upsert({
            where: { razorpayTokenId: tokenId },
            update: {
              userId,
              razorpayCustomerId: customerId,
              status: "ACTIVE",
              bankName: cardMeta.issuer || cardMeta.network || "Card",
              cardNetwork: cardMeta.network || "VISA",
              cardType: cardMeta.type || "credit",
              last4: String(cardMeta.last4).slice(-4),
              cardholderName: cardMeta.name || null,
              expiryMonth: cardMeta.expiry_month ? String(cardMeta.expiry_month).padStart(2, "0") : null,
              expiryYear: cardMeta.expiry_year ? String(cardMeta.expiry_year).slice(-2) : null,
            },
            create: {
              userId,
              razorpayCustomerId: customerId,
              razorpayTokenId: tokenId,
              bankName: cardMeta.issuer || cardMeta.network || "Card",
              cardNetwork: cardMeta.network || "VISA",
              cardType: cardMeta.type || "credit",
              last4: String(cardMeta.last4).slice(-4),
              cardholderName: cardMeta.name || null,
              expiryMonth: cardMeta.expiry_month ? String(cardMeta.expiry_month).padStart(2, "0") : null,
              expiryYear: cardMeta.expiry_year ? String(cardMeta.expiry_year).slice(-2) : null,
              isDefault: cards.length === 0,
              status: "ACTIVE",
            },
          })
          .catch(() => {});
      }
    }
    if (tokens.length > 0) {
      cards = await prisma.userSavedCard.findMany({
        where: { userId, status: "ACTIVE" },
        orderBy: [{ isDefault: "desc" }, { createdAt: "desc" }],
      });
    }
  }

  res.status(200).json({
    success: true,
    key_id: process.env.RAZORPAY_KEY_ID || null,
    customer_id: customerId,
    cards: cards.map((c) => ({
      id: c.id,
      tokenId: c.razorpayTokenId?.startsWith("token_") ? c.razorpayTokenId : null,
      razorpayTokenId: c.razorpayTokenId?.startsWith("token_") ? c.razorpayTokenId : null,
      bankName: c.bankName,
      cardNetwork: c.cardNetwork,
      cardType: c.cardType,
      last4: c.last4,
      cardholderName: c.cardholderName,
      expiryMonth: c.expiryMonth,
      expiryYear: c.expiryYear,
      isDefault: c.isDefault,
      status: c.status,
    })),
  });
});

/**
 * POST /api/cards/save
 * Save card metadata (zero PAN stored)
 */
export const saveCardTokenHandler = asyncHandler(async (req: Request, res: Response) => {
  const {
    bankName = "HDFC Bank",
    cardNetwork = "Visa",
    cardType = "credit",
    last4,
    cardholderName = "Cikka Member",
    expiryMonth = "08",
    expiryYear = "28",
    isDefault = false,
  } = req.body;

  if (!last4 || last4.length < 4) {
    res.status(400).json({
      success: false,
      error: "Last 4 digits of card are required",
    });
    return;
  }

  const userId = (req as any).user?.id;
  if (!userId) {
    res.status(401).json({ success: false, error: "Authentication required" });
    return;
  }

  const cleanLast4 = last4.replace(/\D/g, "").slice(-4);
  const existingCard = await prisma.userSavedCard.findFirst({
    where: {
      userId,
      last4: cleanLast4,
      bankName: { equals: bankName, mode: "insensitive" },
      status: "ACTIVE",
    },
  });

  const savedCard = existingCard
    ? await prisma.userSavedCard.update({
        where: { id: existingCard.id },
        data: {
          cardNetwork,
          cardType,
          cardholderName,
          expiryMonth,
          expiryYear,
        },
      })
    : await prisma.userSavedCard.create({
        data: {
          userId,
          razorpayTokenId: `card_${Date.now()}_${cleanLast4}`,
          bankName,
          cardNetwork,
          cardType,
          last4: cleanLast4,
          cardholderName,
          expiryMonth,
          expiryYear,
          isDefault: Boolean(isDefault),
          status: "ACTIVE",
        },
      });

  res.status(201).json({
    success: true,
    message: "Card saved successfully",
    card: {
      id: savedCard.id,
      tokenId: null,
      bankName: savedCard.bankName,
      cardNetwork: savedCard.cardNetwork,
      cardType: savedCard.cardType,
      last4: savedCard.last4,
      isDefault: savedCard.isDefault,
    },
  });
});

/**
 * DELETE /api/cards/:id
 * Remove saved card
 */
export const deleteCardTokenHandler = asyncHandler(async (req: Request, res: Response) => {
  const { id } = req.params;
  await prisma.userSavedCard.updateMany({
    where: { id: String(id) },
    data: { status: "DELETED" },
  });

  res.status(200).json({
    success: true,
    message: "Card removed successfully",
  });
});
