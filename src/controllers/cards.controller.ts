import { Request, Response } from "express";
import { prisma } from "../config/prisma";
import { razorpayTokenService } from "../services/razorpayToken.service";
import { asyncHandler } from "../utils/asyncHandler";

/** Authenticated identity only — never trust phone/userId from query or body. */
async function cardOwner(req: Request): Promise<{ userId: string; phone: string | null }> {
  const userId = req.user!.id;
  const user = await prisma.user.findUnique({ where: { id: userId }, select: { phone: true } });
  return { userId, phone: user?.phone || null };
}

/**
 * GET /api/cards/saved
 * Fetch all active saved tokenized credit cards for the user (RBI CoF compliant)
 */
export const getSavedCardsHandler = asyncHandler(async (req: Request, res: Response) => {
  const owner = await cardOwner(req);
  let cards = await razorpayTokenService.getSavedCards(owner.phone || "", owner.userId);
  let customerId =
    cards.find(
      (c) =>
        c.razorpayCustomerId &&
        /^cust_[A-Za-z0-9]{10,}$/.test(c.razorpayCustomerId) &&
        !/^cust_\d+$/.test(c.razorpayCustomerId)
    )?.razorpayCustomerId || null;

  if (!customerId && owner.phone) {
    try {
      customerId = await razorpayTokenService.getOrCreateCustomer(owner.phone);
    } catch { }
  }

  if (customerId) {
    try {
      await razorpayTokenService.syncCustomerTokens({
        userId: owner.userId,
        phone: owner.phone,
        customerId,
      });
      cards = await razorpayTokenService.getSavedCards(owner.phone || "", owner.userId);
    } catch (err: any) {
      console.warn(`[GetSavedCards Token Sync Notice]: ${err?.message}`);
    }
  }

  res.status(200).json({
    success: true,
    customer_id: customerId,
    cards: cards.map((c) => ({
      id: c.id,
      tokenId: c.razorpayTokenId,
      customerId: c.razorpayCustomerId,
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
 * POST /api/cards/tokenize
 * Tokenize newly added card and store token (RBI compliant - zero PAN stored)
 */
export const saveCardTokenHandler = asyncHandler(async (req: Request, res: Response) => {
  const {
    bankName = "HDFC Bank",
    cardNetwork = "Visa",
    cardType = "credit",
    last4,
    cardholderName = "Sujal Sharma",
    expiryMonth = "08",
    expiryYear = "28",
    isDefault = false,
  } = req.body;
  const owner = await cardOwner(req);
  const phone = owner.phone || "";

  if (!last4 || last4.length < 4) {
    res.status(400).json({
      success: false,
      error: "Last 4 digits of card are required for tokenization record",
    });
    return;
  }

  const savedCard = await razorpayTokenService.saveCardToken({
    phone,
    userId: owner.userId,
    bankName,
    cardNetwork,
    cardType,
    last4: last4.slice(-4),
    cardholderName,
    expiryMonth,
    expiryYear,
    isDefault,
  });

  res.status(201).json({
    success: true,
    message: "Card securely tokenized as per RBI guidelines",
    card: {
      id: savedCard.id,
      tokenId: savedCard.razorpayTokenId,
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
 * Revoke and remove saved card token
 */
export const deleteCardTokenHandler = asyncHandler(async (req: Request, res: Response) => {
  const { id } = req.params;

  const result = await razorpayTokenService.deleteCardToken(id, await cardOwner(req));
  if (result.count === 0) {
    res.status(404).json({ success: false, error: "Card not found" });
    return;
  }

  res.status(200).json({
    success: true,
    message: "Card token revoked successfully",
  });
});
