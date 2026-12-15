import { Request, Response } from "express";
import { prisma } from "../config/prisma";
import { isRealRazorpayToken, razorpayTokenService } from "../services/razorpayToken.service";
import { razorpayService } from "../services/razorpay.service";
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
    cardholderName = "CIKKA MEMBER",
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

  const last4 = String(req.query.last4 || "").replace(/\D/g, "").slice(-4) || undefined;
  const result = await razorpayTokenService.deleteCardToken(id, await cardOwner(req), last4);
  if (result.count === 0) {
    res.status(404).json({ success: false, error: "Card not found" });
    return;
  }

  res.status(200).json({
    success: true,
    message: "Card removed",
    razorpayTokensDeleted: result.razorpayTokensDeleted,
    razorpayTokensFailed: result.razorpayTokensFailed,
  });
});

/** ₹1 verification payment used to tokenise a card through Razorpay's hosted checkout; refunded at once. */
export const TOKENIZE_VERIFY_AMOUNT_PAISE = 100;
const TOKENIZE_PURPOSE = "CARD_TOKENIZE";

/**
 * POST /api/cards/tokenize/order  — body: { last4, consent: true }
 * Creates the Razorpay order for "Save Card for 1-Tap Payments". The card number, expiry, CVV and OTP are
 * entered only on Razorpay's own screen; Cikka never receives them.
 */
export const tokenizeOrderHandler = asyncHandler(async (req: Request, res: Response) => {
  const owner = await cardOwner(req);
  const last4 = String(req.body?.last4 || "").replace(/\D/g, "").slice(-4);
  if (req.body?.consent !== true) {
    res.status(400).json({ success: false, code: "CONSENT_REQUIRED", error: "Please accept the RBI card tokenisation consent." });
    return;
  }
  if (last4.length !== 4) {
    res.status(400).json({ success: false, code: "LAST4_REQUIRED", error: "Card last 4 digits are required." });
    return;
  }
  const user = await prisma.user.findUnique({ where: { id: owner.userId }, select: { name: true, email: true } });
  const customerId = await razorpayService.ensureCustomer({ name: user?.name, email: user?.email, contact: owner.phone });
  if (!customerId) {
    res.status(400).json({ success: false, code: "CUSTOMER_UNAVAILABLE", error: "Could not set up card saving. Please try again." });
    return;
  }
  const order = await razorpayService.createOrder({
    amount: TOKENIZE_VERIFY_AMOUNT_PAISE,
    receipt: `tok_${Date.now()}`,
    notes: { purpose: TOKENIZE_PURPOSE, userId: owner.userId, last4 },
  });
  res.status(200).json({
    success: true,
    order_id: order.order_id,
    key_id: order.key_id,
    amount: TOKENIZE_VERIFY_AMOUNT_PAISE,
    currency: "INR",
    customer_id: customerId,
  });
});

/**
 * POST /api/cards/tokenize/complete — body: { razorpay_order_id, razorpay_payment_id, razorpay_signature, last4 }
 * Verifies the payment, stores the Razorpay token, refunds the ₹1 and returns the card's Bank + Network.
 */
export const tokenizeCompleteHandler = asyncHandler(async (req: Request, res: Response) => {
  const owner = await cardOwner(req);
  const { razorpay_order_id, razorpay_payment_id, razorpay_signature } = req.body || {};
  const expectedLast4 = String(req.body?.last4 || "").replace(/\D/g, "").slice(-4);

  if (!razorpayService.verifyPaymentSignature(razorpay_order_id, razorpay_payment_id, razorpay_signature)) {
    res.status(400).json({ success: false, code: "INVALID_SIGNATURE", error: "Card verification failed." });
    return;
  }
  const notes = await razorpayService.fetchOrderNotes(razorpay_order_id);
  if (notes?.purpose !== TOKENIZE_PURPOSE || notes?.userId !== owner.userId) {
    res.status(400).json({ success: false, code: "ORDER_MISMATCH", error: "This verification does not belong to your account." });
    return;
  }

  const refund = () =>
    razorpayService
      .refundPayment(razorpay_payment_id, TOKENIZE_VERIFY_AMOUNT_PAISE, { purpose: TOKENIZE_PURPOSE })
      .catch((e: any) => ({ success: false, error: e?.message }));

  const saved = await razorpayTokenService.syncTokenFromPayment({
    userId: owner.userId,
    phone: owner.phone || undefined,
    paymentId: razorpay_payment_id,
  });
  const refundRes = await refund();
  if (!refundRes?.success) {
    console.warn(`[Tokenize] ₹1 verification refund failed for ${razorpay_payment_id}: ${(refundRes as any)?.error || "unknown"}`);
  }

  if (!saved || !isRealRazorpayToken(saved.razorpayTokenId)) {
    res.status(400).json({ success: false, code: "TOKEN_NOT_CREATED", error: "Razorpay did not save this card. Please try again." });
    return;
  }
  // The card entered on Razorpay must be the Cikka Pay card the user tapped.
  if (expectedLast4 && saved.last4 !== expectedLast4) {
    if (saved.razorpayCustomerId) {
      await razorpayService.deleteCustomerToken(saved.razorpayCustomerId, saved.razorpayTokenId).catch(() => false);
    }
    await prisma.userSavedCard.update({ where: { id: saved.id }, data: { status: "REVOKED" } });
    res.status(400).json({
      success: false,
      code: "CARD_MISMATCH",
      error: `That card ends in ${saved.last4}, not ${expectedLast4}. Please enter the card ending in ${expectedLast4}.`,
    });
    return;
  }

  res.status(200).json({
    success: true,
    message: "Card saved for 1-tap payments",
    refunded: Boolean(refundRes?.success),
    card: {
      id: saved.id,
      tokenId: saved.razorpayTokenId,
      bankName: saved.bankName,
      cardNetwork: saved.cardNetwork,
      cardType: saved.cardType,
      last4: saved.last4,
    },
  });
});
