import { Request, Response } from "express";
import { refundTokenizeCharge } from "../services/tokenizeRefund.service";
import { config } from "../config/env";
import { prisma } from "../config/prisma";
import { Prisma } from "../generated/prisma/client";
import { isRealRazorpayToken, razorpayTokenService, DebitNotAllowedInPayError, normalizeCardType } from "../services/razorpayToken.service";
import { razorpayService } from "../services/razorpay.service";
import { asyncHandler } from "../utils/asyncHandler";

/** Authenticated identity only — never trust phone/userId from query or body. */
async function cardOwner(req: Request): Promise<{ userId: string; phone: string | null }> {
  const userId = req.user!.id;
  const user = await prisma.user.findUnique({ where: { id: userId }, select: { phone: true } });
  return { userId, phone: user?.phone || null };
}

/**
 * GET /api/cards/saved   (also GET /api/cards)
 * Default (no scope): Cikka Pay list = PAY-scope CREDIT cards only (feeds the deck, bill fetch, card art).
 * ?scope=mall: Mall checkout list = every active saved token (credit + debit/prepaid, PAY and MALL).
 */
export const getSavedCardsHandler = asyncHandler(async (req: Request, res: Response) => {
  const owner = await cardOwner(req);
  const scope: "pay" | "mall" = String(req.query.scope || "").toLowerCase() === "mall" ? "mall" : "pay";
  let cards = await razorpayTokenService.getSavedCards(owner.phone || "", owner.userId, scope);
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
      cards = await razorpayTokenService.getSavedCards(owner.phone || "", owner.userId, scope);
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
      savedFor: c.savedFor,
      last4: c.last4,
      cardholderName: c.cardholderName,
      expiryMonth: c.expiryMonth,
      expiryYear: c.expiryYear,
      isDefault: c.isDefault,
      status: c.status,
      artId: (c as any).artId ?? null,
      customArt: (c as any).customArt ?? null,
    })),
  });
});

/**
 * Normalises POST /cards/save input. No environment invents card data: bankName and last4 are
 * mandatory; unknown network is "Unknown" and unknown expiry stays empty.
 */
export function resolveCardSaveInput(body: any, _isProduction?: boolean):
  | { ok: true; value: { bankName: string; cardNetwork: string; cardType: string; savedFor: "PAY" | "MALL"; last4: string; cardholderName: string; expiryMonth?: string; expiryYear?: string; isDefault: boolean } }
  | { ok: false; error: string } {
  const str = (v: unknown) => (typeof v === "string" ? v.trim() : "");
  const digits = str(body.last4).replace(/\D/g, "");
  if (digits.length < 4) {
    return { ok: false, error: "Last 4 digits of card are required for tokenization record" };
  }
  const bankName = str(body.bankName);
  if (!bankName) {
    return { ok: false, error: "bankName is required" };
  }
  return {
    ok: true,
    value: {
      bankName,
      cardNetwork: str(body.cardNetwork) || "Unknown",
      // Missing/unrecognised type is 'unknown' (treated as Mall-only); the server never assumes credit.
      cardType: normalizeCardType(body.cardType),
      savedFor: String(body.savedFor || body.scope || "").toUpperCase() === "MALL" ? "MALL" : "PAY",
      last4: digits.slice(-4),
      cardholderName: str(body.cardholderName) || "CIKKA MEMBER",
      expiryMonth: str(body.expiryMonth) || undefined,
      expiryYear: str(body.expiryYear) || undefined,
      isDefault: Boolean(body.isDefault),
    },
  };
}

/**
 * POST /api/cards/save
 * POST /api/cards/tokenize
 * Tokenize newly added card and store token (RBI compliant - zero PAN stored)
 */
export const saveCardTokenHandler = asyncHandler(async (req: Request, res: Response) => {
  const body = req.body || {};
  const owner = await cardOwner(req);
  const phone = owner.phone || "";
  const resolved = resolveCardSaveInput(body, config.isProduction);
  if (!resolved.ok) {
    res.status(400).json({ success: false, error: resolved.error });
    return;
  }
  const { bankName, cardNetwork, cardType, savedFor, last4, cardholderName, expiryMonth, expiryYear, isDefault } = resolved.value;

  let savedCard: Awaited<ReturnType<typeof razorpayTokenService.saveCardToken>>;
  try {
    savedCard = await razorpayTokenService.saveCardToken({
    phone,
    userId: owner.userId,
    bankName,
    cardNetwork,
    cardType,
    last4,
    cardholderName,
    expiryMonth,
    expiryYear,
    isDefault,
    savedFor,
  });
  } catch (e) {
    if (e instanceof DebitNotAllowedInPayError) {
      res.status(400).json({ success: false, code: e.code, error: e.message });
      return;
    }
    throw e;
  }

  res.status(201).json({
    success: true,
    message: "Card securely tokenized as per RBI guidelines",
    card: {
      id: savedCard.id,
      tokenId: savedCard.razorpayTokenId,
      bankName: savedCard.bankName,
      cardNetwork: savedCard.cardNetwork,
      cardType: savedCard.cardType,
      savedFor: savedCard.savedFor,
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

const NETWORK_PATCH: Record<string, string> = { visa: "VISA", mastercard: "MASTERCARD", rupay: "RUPAY", amex: "AMEX" };

/**
 * PATCH /api/cards/:id/network  { network: "visa|mastercard|rupay|amex" }
 * Stores the network detected by the Card Art IIN lookup. Owner-scoped by card id AND user id (no IDOR);
 * the id alone is never enough. Unknown card or someone else's card -> the same 404.
 */
export const updateCardNetworkHandler = asyncHandler(async (req: Request, res: Response) => {
  const raw = (req.body as any)?.network;
  const network = typeof raw === "string" ? NETWORK_PATCH[raw] : undefined;
  if (!network || !Object.prototype.hasOwnProperty.call(NETWORK_PATCH, raw)) {
    res.status(400).json({ success: false, code: "INVALID_NETWORK" });
    return;
  }
  const r = await prisma.userSavedCard.updateMany({
    where: { id: String(req.params.id), userId: req.user!.id, status: "ACTIVE" },
    data: { cardNetwork: network },
  });
  if (r.count === 0) {
    res.status(404).json({ success: false, error: "Card not found" });
    return;
  }
  res.status(200).json({ success: true, network });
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

  if (expectedLast4.length !== 4) {
    res.status(400).json({ success: false, code: "LAST4_REQUIRED", error: "Card last 4 digits are required." });
    return;
  }
  if (!razorpayService.verifyPaymentSignature(razorpay_order_id, razorpay_payment_id, razorpay_signature)) {
    res.status(400).json({ success: false, code: "INVALID_SIGNATURE", error: "Card verification failed." });
    return;
  }
  const notes = await razorpayService.fetchOrderNotes(razorpay_order_id);
  if (notes?.purpose !== TOKENIZE_PURPOSE || notes?.userId !== owner.userId) {
    res.status(400).json({ success: false, code: "ORDER_MISMATCH", error: "This verification does not belong to your account." });
    return;
  }

  // The payment must be the Rs 1 verification charge of THIS order, and actually paid (no token is saved otherwise).
  const basics = await razorpayService.fetchPaymentBasics(razorpay_payment_id);
  if (basics) {
    if (basics.orderId !== razorpay_order_id || basics.amountPaise !== TOKENIZE_VERIFY_AMOUNT_PAISE || (basics.status !== "captured" && basics.status !== "authorized")) {
      res.status(400).json({ success: false, code: "VERIFY_PAYMENT_INVALID", error: "Card verification payment is invalid." });
      return;
    }
  } else if (config.isProduction) {
    res.status(503).json({ success: false, code: "VERIFY_UNAVAILABLE", error: "Could not confirm the card verification payment. Please try again." });
    return;
  }

  const refund = () => refundTokenizeCharge(razorpay_payment_id, owner.userId);

  let saved: Awaited<ReturnType<typeof razorpayTokenService.syncTokenFromPayment>>;
  try {
    saved = await razorpayTokenService.syncTokenFromPayment({
      userId: owner.userId,
      phone: owner.phone || undefined,
      paymentId: razorpay_payment_id,
      purpose: "PAY",
    });
  } catch (e) {
    // The Rs1 was captured: refund on this failure path too, then surface the error.
    await refund();
    if (e instanceof DebitNotAllowedInPayError) {
      res.status(400).json({ success: false, code: e.code, error: e.message });
      return;
    }
    throw e;
  }
  const refundRes = await refund();
  if (!refundRes?.success) {
    console.warn(`[Tokenize] ₹1 refund for ${razorpay_payment_id} failed; queued for automatic retry.`);
  }

  if (!saved || !isRealRazorpayToken(saved.razorpayTokenId)) {
    res.status(400).json({ success: false, code: "TOKEN_NOT_CREATED", error: "Razorpay did not save this card. Please try again." });
    return;
  }
  // The card entered on Razorpay must be the Cikka Pay card the user tapped.
  if (saved.last4 !== expectedLast4) {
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
      savedFor: saved.savedFor,
      last4: saved.last4,
    },
  });
});

const ART_ID_RE = /^[A-Za-z0-9_.-]{1,80}$/;

/**
 * PATCH /api/cards/art  { last4, bankName, artId?, customArt? }
 * Card Art follows the account. The card is found by last4 + bank (the app's local id and the server id can differ).
 * artId / customArt: a value sets it, null clears it, omitted leaves it. Nothing here is card data - only a design.
 */
export const updateCardArtHandler = asyncHandler(async (req: Request, res: Response) => {
  const body = (req.body || {}) as any;
  const last4 = String(body.last4 || "").replace(/\D/g, "").slice(-4);
  const bankName = typeof body.bankName === "string" ? body.bankName.trim() : "";
  if (last4.length !== 4 || !bankName) {
    res.status(400).json({ success: false, error: "last4 and bankName are required" });
    return;
  }
  const data: Record<string, unknown> = {};
  if ("artId" in body) {
    if (body.artId === null) data.artId = null;
    else if (typeof body.artId === "string" && ART_ID_RE.test(body.artId)) data.artId = body.artId;
    else {
      res.status(400).json({ success: false, error: "Invalid artId" });
      return;
    }
  }
  if ("customArt" in body) {
    if (body.customArt === null) data.customArt = Prisma.DbNull;
    else if (typeof body.customArt === "object" && !Array.isArray(body.customArt) && JSON.stringify(body.customArt).length <= 4000) {
      data.customArt = body.customArt;
    } else {
      res.status(400).json({ success: false, error: "Invalid customArt" });
      return;
    }
  }
  if (Object.keys(data).length === 0) {
    res.status(400).json({ success: false, error: "Nothing to update" });
    return;
  }
  const r = await prisma.userSavedCard.updateMany({
    where: { userId: req.user!.id, status: "ACTIVE", last4, bankName: { equals: bankName, mode: "insensitive" } },
    data: data as any,
  });
  res.status(200).json({ success: true, updated: r.count });
});
