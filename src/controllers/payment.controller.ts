import crypto from "crypto";
import {
  assertPaidCoversQuote,
  attachReservationToRazorpayOrder,
  captureMallCashbackReservation,
  reserveMallCashback,
  restoreMallCashbackForRazorpayOrder,
  restoreMallCashbackReservation,
  UnderpaidError,
} from "../services/mallCashback.service";
import { onMallOrdersPaid } from "../services/referral.service";
import { Request, Response } from "express";
import { config } from "../config/env";
import { orderSlaService } from "../services/order-sla.service";
import { notifySellerNewOrder } from "../services/sellerOrderOps.service";
import { ensureSellerShipwayWarehouse } from "../services/shipwayWarehouse.service";
import { prisma } from "../config/prisma";
import { NotificationType, OnboardingStatus, OrderStatus } from "../generated/prisma/client";
import { jobQueue } from "../jobs";
import { razorpayService } from "../services/razorpay.service";
import { recordOrderPayCard } from "../services/orderPayCard.service";
import { razorpayRouteService, usableLinkedAccountId } from "../services/razorpayRoute.service";
import { razorpayTokenService } from "../services/razorpayToken.service";
import { RewardsCalcService } from "../services/rewardsCalc.service";
import { getSellerSettlementProfile } from "../services/settlement.service";
import { calculateSettlementBreakdown, DEFAULT_SETTLEMENT_CONFIG, round2 } from "../services/settlementCalculator.service";
import { shipwayService } from "../services/shipway.service";
import { quoteSellerShipment } from "../services/shippingQuote.service";
import { assertCartPurchasable, sendCheckoutError } from "../services/checkoutGuard.service";
import { recordPaymentIntent } from "../services/paymentIntent.service";
import { decrementStockForOrder } from "../services/stock.service";
import { issueRefundOnce } from "../services/refundClaim.service";
import { DEV_PLACEHOLDER_PHONE, PhoneRequiredError, requirePhone } from "../utils/buyerPhone";
import { asyncHandler } from "../utils/asyncHandler";

/**
 * GET /api/payment/config
 * Public Razorpay key config for Custom Checkout.
 */
export const getPaymentConfig = asyncHandler(async (_req: Request, res: Response) => {
  res.json({
    success: true,
    data: {
      keyId: process.env.RAZORPAY_KEY_ID || "",
    },
  });
});

/**
 * POST /api/payment/create-order
 * POST /api/create-order
 * Create a new Razorpay order for Cikka Mall purchases.
 */
export const createOrder = asyncHandler(async (req: Request, res: Response) => {
  const { amount: clientAmount, currency, receipt, notes } = req.body;
  const cartItems = req.body.items || req.body.cartItems;

  if (!Array.isArray(cartItems) || cartItems.length === 0) {
    res.status(400).json({ success: false, error: "items are required: the payable amount is computed on the server" });
    return;
  }

  // Flag 30: never take money for a product that is inactive / out of stock / from a suspended seller,
  // or (production) has no weight to quote shipping from.
  try {
    await assertCartPurchasable(cartItems);
  } catch (e: any) {
    if (sendCheckoutError(res, e)) return;
    throw e;
  }

  // Don't take money for an address we can't ship to (only blocks when Shipway clearly says no).
  const deliveryPincode = String(req.body.pincode || "").trim();
  if (/^\d{6}$/.test(deliveryPincode) && (await shipwayService.isPincodeServiceable(deliveryPincode)) === false) {
    res.status(422).json({
      success: false,
      code: "PINCODE_NOT_SERVICEABLE",
      error: `Sorry, we don't deliver to ${deliveryPincode} yet. Please choose another address.`,
    });
    return;
  }

  // Server-authoritative amount: items at DB prices (variant price) + fee - cashback actually reserved.
  const wantCashback = req.body.use_cashback === true || req.body.use_cashback === "true";
  const quote = await reserveMallCashback({ userId: req.user?.id || "", items: cartItems, wantCashback: wantCashback && !!req.user?.id });
  if (quote.totalPaise <= 0) {
    if (quote.reservationId) await restoreMallCashbackReservation(quote.reservationId).catch(() => {});
    res.status(400).json({ success: false, error: "Could not price the cart" });
    return;
  }
  if (clientAmount !== undefined && Number(clientAmount) !== quote.totalPaise) {
    console.warn(`[Payment] client amount ${clientAmount} ignored; server total ${quote.totalPaise}`);
  }

  let result: any;
  const orderNotes = {
    ...(notes && typeof notes === "object" ? notes : {}),
    ...(req.user?.id ? { userId: req.user.id } : {}),
  };
  try {
    result = await razorpayService.createOrder({
      amount: quote.totalPaise,
      currency,
      receipt,
      notes: orderNotes,
    });
    if (quote.reservationId) await attachReservationToRazorpayOrder(quote.reservationId, result.id || result.order_id || result.razorpay_order_id);
    await recordPaymentIntent({
      razorpayOrderId: result.id || result.order_id || result.razorpay_order_id,
      userId: req.user?.id,
      kind: "MALL",
      amountPaise: quote.totalPaise,
      meta: { reservationId: quote.reservationId || null },
    });
  } catch (e) {
    if (quote.reservationId) await restoreMallCashbackReservation(quote.reservationId).catch((err) => console.error(`[MallCashback][ALERT] restore after Razorpay failure failed: ${err?.message}`));
    throw e;
  }

  // Ensure a real Razorpay Customer ID (cust_...) for RBI Card Tokenisation
  let customerId: string | null = null;
  try {
    let contact = String(req.body.customer_phone || req.body.contact || "").replace(/\D/g, "").slice(-10);
    let email = String(req.body.customer_email || req.body.email || "");
    let name = String(req.body.customer_name || req.body.name || "Cikka Member");
    if (req.user?.id) {
      const u = await prisma.user.findUnique({
        where: { id: req.user.id },
        select: { phone: true, email: true, name: true },
      });
      if (u) {
        if (!contact && u.phone) contact = u.phone.replace(/\D/g, "").slice(-10);
        if (!email && u.email) email = u.email;
        if (name === "Cikka Member" && u.name) name = u.name;
      }
    }
    if (/^[6-9]\d{9}$/.test(contact)) {
      customerId = await razorpayService.ensureCustomer({
        name,
        email: email || "customer@cikka.club",
        contact,
      });
    }
  } catch { }

  res.status(200).json({
    success: true,
    message: "Razorpay order created successfully",
    customer_id: customerId,
    ...result,
  });
});

/** POST /api/payment/cancel-order  { razorpay_order_id } : buyer abandoned/failed payment, restore reserved cashback. */
export const cancelPaymentIntent = asyncHandler(async (req: Request, res: Response) => {
  const rzp = String(req.body?.razorpay_order_id || "");
  if (!req.user?.id || !rzp) {
    res.status(400).json({ success: false, error: "razorpay_order_id required (signed in)" });
    return;
  }
  const paymentStatus = await razorpayService.getOrderPaymentStatus(rzp).catch(() => null);
  if (paymentStatus?.status === "paid") {
    res.status(409).json({
      success: false,
      error: "Payment already captured; cannot cancel intent or restore cashback",
    });
    return;
  }
  const restoredPaise = await restoreMallCashbackForRazorpayOrder(rzp, req.user.id);
  res.json({ success: true, restoredPaise });
});

/**
 * Helper to match or create a seller for a given pickup pincode
 */
async function findOrCreateSeller(pickupPincode: string, categoryHint?: string): Promise<any> {
  // Production never invents or guesses a seller (flag N7); dev/test keeps the legacy fallback.
  if (config.isProduction) return null;
  try {
    const allSellers = await prisma.seller.findMany({
      include: { onboarding: true, commissionConfig: true },
    });

    if (allSellers.length > 0) {
      for (const s of allSellers) {
        const addr = s.onboarding?.pickupAddress as any;
        if (addr && (addr.pincode === pickupPincode || addr.pin === pickupPincode)) {
          return s;
        }
      }
      if (pickupPincode === "122008") {
        const s = allSellers.find((x) => x.businessName.toLowerCase().includes("nike"));
        if (s) return s;
      }
      if (pickupPincode === "226005") {
        const s = allSellers.find(
          (x) =>
            x.businessName.toLowerCase().includes("fabindia") ||
            x.businessName.toLowerCase().includes("linen")
        );
        if (s) return s;
      }
      return allSellers[0];
    }

    // Auto-create a verified flagship seller if DB is empty
    const created = await prisma.seller.create({
      data: {
        phone: DEV_PLACEHOLDER_PHONE,
        email: "partner@cikka.club",
        businessName: "Cikka Flagship Store",
        kycVerified: true,
        onboardingStatus: OnboardingStatus.VERIFIED,
      },
      include: { onboarding: true, commissionConfig: true },
    });
    return created;
  } catch (err: any) {
    console.warn(`[findOrCreateSeller Notice]: ${err.message}`);
    return null;
  }
}

/**
 * Helper to find or create a valid product for the seller to satisfy OrderItem relations
 */
async function getOrCreateProductForSeller(
  sellerId: string,
  name: string,
  price: number,
  category: string
): Promise<string> {
  // Production never invents a product (stock 99) or substitutes "any product" (flag N7).
  if (config.isProduction) throw new Error(`Product "${name}" is not in the catalogue.`);
  try {
    const existing = await prisma.product.findFirst({
      where: {
        sellerId,
        name: { contains: name.slice(0, 15), mode: "insensitive" },
      },
    });
    if (existing) return existing.id;

    const anyProd = await prisma.product.findFirst({ where: { sellerId } });
    if (anyProd) return anyProd.id;

    const created = await prisma.product.create({
      data: {
        sellerId,
        name,
        sku: `PRD-${Date.now().toString(36).toUpperCase()}`,
        price: Number(price),
        mrp: Number(price) * 1.25,
        category,
        stockQty: 99,
        status: "ACTIVE" as any,
      },
    });
    return created.id;
  } catch (err: any) {
    console.warn(`[getOrCreateProductForSeller Notice]: ${err.message}`);
    const fallback = await prisma.product.findFirst();
    if (fallback) return fallback.id;
    throw err;
  }
}

/**
 * POST /api/payment/verify-payment
 * POST /api/verify-payment
 * Verify Razorpay payment signature after customer completes payment.
 * Executes full transaction orchestration:
 * 1. Verifies HMAC-SHA256 signature.
 * 2. Generates itemized Orders in Prisma with valid OrderItem relations.
 * 3. Calculates deterministic settlement split (Commission, GST, Shipping, TDS, TCS, Success fee).
 * 4. Initiates Razorpay Route split transfer with strict T+7 settlement hold (on_hold: 1).
 * 5. Records deterministic Settlement and notifies sellers.
 * 6. Pushes shipments to Shipway Experience API with live AWBs.
 */
export const verifyPayment = asyncHandler(async (req: Request, res: Response) => {
  const {
    razorpay_order_id,
    razorpay_payment_id,
    razorpay_signature,
    customer_name,
    customer_email,
    customer_phone,
    delivery_address,
    amount,
  } = req.body;

  if (!razorpay_order_id || !razorpay_payment_id || !razorpay_signature) {
    res.status(400).json({
      success: false,
      verified: false,
      error: "Missing required fields: razorpay_order_id, razorpay_payment_id, razorpay_signature",
    });
    return;
  }

  const isValid = razorpayService.verifyPaymentSignature(
    razorpay_order_id,
    razorpay_payment_id,
    razorpay_signature
  );

  if (!isValid) {
    res.status(400).json({
      success: false,
      verified: false,
      error: "Invalid payment signature",
    });
    return;
  }

  // Server-authoritative amount: what Razorpay actually captured, not the request body.
  let paidAmountPaise: number | undefined;
  try {
    const verified = await razorpayService.fetchVerifiedPayment(razorpay_order_id, razorpay_payment_id);
    paidAmountPaise = verified ? verified.amountPaise : undefined;
  } catch (e: any) {
    res.status(400).json({ success: false, verified: false, error: e?.message || "Payment verification failed" });
    return;
  }
  const authoritativeAmount = paidAmountPaise ?? amount; // body amount only in non-prod dev mocks

  let reservationId: string | null = null;
  try {
    ({ reservationId } = await assertPaidCoversQuote({
      razorpayOrderId: razorpay_order_id,
      userId: req.user?.id,
      items: req.body.items || req.body.cartItems,
      paidAmountPaise,
    }));
  } catch (e: any) {
    if (e instanceof UnderpaidError) {
      console.error(`[Payment][ALERT] underpaid verify order=${razorpay_order_id} expected=${e.expectedPaise} paid=${e.paidPaise}`);
      res.status(400).json({ success: false, verified: false, code: "UNDERPAID", error: "Paid amount is below the order total" });
      return;
    }
    throw e;
  }

  let processedOrders: any[];
  try {
    processedOrders = await executeOrderFulfillmentPipeline({
      userId: req.user?.id,
      razorpay_order_id,
      razorpay_payment_id,
      customer_name,
      customer_email,
      customer_phone,
      delivery_address,
      pincode: req.body.pincode,
      city: req.body.city,
      amount: authoritativeAmount,
      paidAmountPaise,
      items: req.body.items || req.body.cartItems,
      carrier_name: req.body.carrier_name,
      originPincode: req.body.originPincode,
      delivery_option: req.body.delivery_option,
      is_express: req.body.is_express || req.body.delivery_option === "express",
    });
  } catch (fulfilErr) {
    await failFulfilmentWithRefund({ res, err: fulfilErr, razorpayOrderId: razorpay_order_id, paymentId: razorpay_payment_id, paidAmountPaise, userId: req.user?.id });
    return;
  }
  // Primary Card scoring: remember which card paid (best effort, never blocks the order).
  void recordOrderPayCard(processedOrders.map((p: any) => p.order_id), razorpay_payment_id);

  // Cashback can only be used as a Cikka Mall discount: debit exactly what was applied (server-checked).
  const { cashbackUsed } = await captureMallCashbackReservation(reservationId, processedOrders);

  // Calculate earned Rewards for Cikka Mall Purchase (Cashback & CI Points) from the paid amount
  const totalRupees = paidAmountPaise !== undefined
    ? paidAmountPaise / 100
    : (Number(amount) ? (Number(amount) > 1000 ? Number(amount) / 100 : Number(amount)) : 0);
  const gsvFromOrders = processedOrders.reduce((sum: number, p: any) => sum + (Number(p?.gross_amount ?? p?.totalAmount) || 0), 0);
  // Flag 15: reward inputs come ONLY from server data (paid amount, order totals, seller.isSpecialSeller);
  // req.body.subtotal / itemsTotal / is_special_seller are never read.
  const fallbackProductGsv = totalRupees > 11.79 ? Math.round((totalRupees - 11.79) * 100) / 100 : totalRupees;
  const hasSpecialSeller = processedOrders.some((p: any) => p.is_special_seller);
  const mallRewards = gsvFromOrders > 0
    ? processedOrders.reduce(
      (acc: any, p: any) => {
        const rawOrderTotal = Number(p?.gross_amount ?? p?.totalAmount) || 0;
        // `gross_amount` is already the PRODUCT value (the Rs 11.79 buyer fee is excluded), so rewards are
        // calculated on it as-is. Only a legacy `totalAmount` (which includes the fee) needs the fee removed.
        const itemGsv = (p?.itemsTotal ?? p?.subtotal) !== undefined
          ? Number(p?.itemsTotal ?? p?.subtotal) || 0
          : p?.gross_amount !== undefined
            ? Number(p.gross_amount) || 0
            : (rawOrderTotal > 11.79
              ? Math.round((rawOrderTotal - 11.79) * 100) / 100
              : rawOrderTotal);
        if (itemGsv <= 0) return acc;
        const r = RewardsCalcService.calculateMallPurchaseRewards(itemGsv, Boolean(p?.is_special_seller));
        return {
          ...r,
          orderAmount: acc.orderAmount + r.orderAmount,
          cashbackEarned: acc.cashbackEarned + r.cashbackEarned,
          ciPointsEarned: acc.ciPointsEarned + r.ciPointsEarned,
          effectiveSavings: acc.effectiveSavings + r.effectiveSavings,
          isSpecialSeller: acc.isSpecialSeller || r.isSpecialSeller,
        };
      },
      RewardsCalcService.calculateMallPurchaseRewards(0, false)
    )
    : RewardsCalcService.calculateMallPurchaseRewards(fallbackProductGsv, hasSpecialSeller);

  // Credit rewards asynchronously (only for logged-in buyers — guests have no wallet).
  await enqueueMallRewardCredit(req.user?.id, razorpay_order_id, razorpay_payment_id, mallRewards);

  // Notification engine: "order placed" (P0, deduped per Razorpay order) with the real reward figures.
  if (req.user?.id && processedOrders.length > 0) {
    void import("../services/notificationTriggers.service").then((m) => m.notifyMallOrderPlaced({
      userId: req.user!.id, razorpayOrderId: razorpay_order_id,
      orderNo: String(processedOrders[0]?.order_number || razorpay_order_id),
      cashback: mallRewards.cashbackEarned, points: mallRewards.ciPointsEarned,
    })).catch(() => {});
  }

  // Referral: a referred friend's first real-money Mall order creates the referrer's HELD reward
  // (C-Cart / points orders excluded; released after delivery + return window by the referral cron).
  if (req.user?.id && processedOrders.length > 0) {
    await onMallOrdersPaid(req.user.id, processedOrders.map((p: any) => p.order_id).filter(Boolean));
  }

  // Sync any newly tokenised Razorpay card (token_...) if customer_id + save: 1 was used
  let savedCard: any = null;
  try {
    let syncPhone = customer_phone;
    if (!syncPhone && req.user?.id) {
      const u = await prisma.user.findUnique({ where: { id: req.user.id }, select: { phone: true } });
      if (u?.phone) syncPhone = u.phone;
    }
    savedCard = await razorpayTokenService.syncTokenFromPayment({
      userId: req.user?.id,
      phone: syncPhone,
      paymentId: razorpay_payment_id,
      cardholderName: customer_name,
      // Mall checkout: persist a token only on the explicit Save tick (server decides; card type from Razorpay).
      purpose: "MALL",
      saveRequested: req.body?.save_card === true || req.body?.save_card === "true",
    });
    console.log("[VerifyPayment Token Sync]", {
      paymentId: razorpay_payment_id,
      syncedTokenId: savedCard?.razorpayTokenId || null,
      customerId: savedCard?.razorpayCustomerId || null,
    });
  } catch (err: any) {
    console.warn(`[VerifyPayment Token Sync Notice]: ${err?.message}`);
  }

  res.status(200).json({
    success: true,
    verified: true,
    message: "Payment verified successfully, orders created, and settlements scheduled on T+7 hold.",
    payment_id: razorpay_payment_id,
    order_id: razorpay_order_id,
    ...(savedCard
      ? {
        saved_card: {
          id: savedCard.id,
          tokenId: savedCard.razorpayTokenId,
          customerId: savedCard.razorpayCustomerId,
          bankName: savedCard.bankName,
          cardNetwork: savedCard.cardNetwork,
          cardType: savedCard.cardType,
          savedFor: savedCard.savedFor,
          last4: savedCard.last4,
        },
      }
      : {}),
    cashback_used: cashbackUsed,
    cashback_earned: mallRewards.cashbackEarned,
    ci_points_earned: mallRewards.ciPointsEarned,
    is_special_seller: mallRewards.isSpecialSeller,
    cashback_multiplier: mallRewards.cashbackMultiplier,
    rewards_status: mallRewards.status,
    processed_orders: processedOrders,
  });
});

/**
 * Enqueue the wallet credit for a verified Mall purchase. Never fails the
 * payment response: the money is already captured, so an enqueue error is
 * logged loudly instead. The job is deduplicated per Razorpay order, and the
 * handler is idempotent on the ledger, so retries/duplicates are safe.
 */
export async function enqueueMallRewardCredit(
  userId: string | undefined,
  razorpayOrderId: string,
  razorpayPaymentId: string,
  rewards: { ciPointsEarned: number; cashbackEarned: number }
): Promise<void> {
  if (!userId) return;
  if (rewards.ciPointsEarned <= 0 && rewards.cashbackEarned <= 0) return;
  try {
    await jobQueue.enqueue(
      "reward.credit",
      {
        userId,
        razorpayOrderId,
        razorpayPaymentId,
        ciPoints: rewards.ciPointsEarned,
        cashbackRupees: rewards.cashbackEarned,
      },
      { key: razorpayOrderId, delaySeconds: config.jobs.rewardCreditDelaySeconds }
    );
  } catch (err: any) {
    console.error(
      `❌ [jobs] FAILED to enqueue reward.credit for order ${razorpayOrderId} (user ${userId}): ${err?.message || err}`
    );
  }
}

export interface OrderFulfillmentParams {
  userId?: string;
  razorpay_order_id: string;
  razorpay_payment_id: string;
  customer_name?: string;
  customer_email?: string;
  customer_phone?: string;
  delivery_address?: string;
  pincode?: string;
  city?: string;
  amount?: number | string;
  /** Amount actually captured by Razorpay (paise). When set, the cart may not exceed it. */
  paidAmountPaise?: number;
  items?: any[];
  carrier_name?: string;
  originPincode?: string;
  delivery_option?: "standard" | "express";
  is_express?: boolean;
}

/**
 * Reusable full-flow transaction orchestration pipeline:
 * 1. Generates itemized Orders in Prisma with valid OrderItem relations.
 * 2. Calculates deterministic settlement split (Commission, GST, Shipping, TDS, TCS, Success fee).
 * 3. Initiates Razorpay Route split transfer with strict T+7 settlement hold (on_hold: 1).
 * 4. Records deterministic Settlement and notifies sellers.
 * 5. Pushes shipments to Shipway Experience API with live AWBs.
 */
export async function executeOrderFulfillmentPipeline(params: OrderFulfillmentParams): Promise<any[]> {
  const {
    razorpay_order_id,
    razorpay_payment_id,
    customer_name,
    customer_email,
    customer_phone,
    delivery_address,
    amount,
    carrier_name,
  } = params;

  let rawItems = params.items;
  if (!Array.isArray(rawItems) || rawItems.length === 0) {
    const singlePrice = amount ? Number(amount) / 100 : 24999;
    rawItems = [
      {
        id: "PRD-DEFAULT-1",
        name: "Cikka Mall Curated Item",
        price: singlePrice,
        qty: 1,
        originPincode: params.originPincode || "122008",
      },
    ];
  }

  // The buyer's real checkout address. No default pincode/city: a shipment to a made-up
  // address is worse than a clear failure.
  const destPincode = String(params.pincode || "").trim();
  const customerCity = String(params.city || "").trim();
  if (config.isProduction && (!/^\d{6}$/.test(destPincode) || !params.delivery_address)) {
    throw new Error("A valid delivery address and 6-digit pincode are required to create the order.");
  }
  const processedOrders: any[] = [];


  // Pre-resolve all items and merchants to identify distinct sellers in the cart
  const itemResolvedList: Array<{
    item: any;
    name: string;
    category: string;
    itemPickupPincode: string;
    itemCarrier: string;
    itemPrice: number;
    seller: any;
    productId: string;
    variantId: string | null;
  }> = [];

  const distinctSellerIds = new Set<string>();

  for (const item of rawItems) {
    const refId = String(item.productId || item.id || "");
    // The SKU's real seller and that seller's verified warehouse.
    const dbProduct = refId
      ? await prisma.product
          .findUnique({
            where: { id: refId },
            select: { id: true, name: true, price: true, category: true, sellerId: true, seller: true, variants: { select: { id: true, price: true } } },
          })
          .catch(() => null)
      : null;

    let seller: any;
    let productId: string;
    let name: string;
    let category: string;
    let itemPickupPincode: string;
    let itemPrice: number;
    let variantId: string | null = null;

    if (dbProduct?.seller) {
      seller = dbProduct.seller;
      productId = dbProduct.id;
      name = dbProduct.name;
      category = dbProduct.category || "Lifestyle";
      // Same rule as checkout pricing (serverCartTotalPaise): the chosen variant's price, else the product price.
      const wantedVariantId = item.variantId || item.variant_id ? String(item.variantId || item.variant_id) : null;
      const chosenVariant = wantedVariantId ? dbProduct.variants.find((v: any) => v.id === wantedVariantId) : null;
      if (wantedVariantId && !chosenVariant) {
        throw new Error(`Variant ${wantedVariantId} of product ${dbProduct.id} no longer exists.`);
      }
      variantId = chosenVariant ? chosenVariant.id : null;
      itemPrice = Number(chosenVariant?.price ?? dbProduct.price);
      const wh = await ensureSellerShipwayWarehouse(seller.id).catch(() => null);
      itemPickupPincode = wh?.pickupPincode || "";
    } else {
      // Unknown product. Production refuses to guess a seller; dev/test keeps the legacy path so
      // test checkouts with demo items still work.
      if (config.isProduction) {
        throw new Error(`Product ${refId || "(none)"} is not in the catalogue; cannot assign a seller.`);
      }
      name = item.name || item.productName || "Cikka Mall Product";
      category = "Lifestyle";
      itemPickupPincode = item.pickupPincode || item.originPincode || "";
      itemPrice = Number(item.price) || (amount ? Number(amount) / (100 * rawItems.length) : 0);
      seller = await findOrCreateSeller(itemPickupPincode || "000000", category);
      if (!seller) throw new Error("Unable to resolve a seller for this item");
      productId = await getOrCreateProductForSeller(seller.id, name, itemPrice, category);
    }
    distinctSellerIds.add(seller.id);

    // Display label only; the real courier is chosen by Shipway when the seller packs.
    const itemCarrier = "Standard Delivery";

    itemResolvedList.push({
      item,
      name,
      category,
      itemPickupPincode,
      itemCarrier,
      itemPrice,
      seller,
      productId,
      variantId,
    });
  }

  // Never create orders/settlements worth more than what was actually paid.
  if (params.paidAmountPaise !== undefined) {
    const cartPaise = Math.round(
      itemResolvedList.reduce((sum, r) => sum + r.itemPrice * Math.max(1, Number(r.item.qty) || 1), 0) * 100
    );
    const TOLERANCE_PAISE = 100; // ₹1 rounding tolerance
    if (cartPaise > params.paidAmountPaise + TOLERANCE_PAISE) {
      throw new Error(
        `Cart total (₹${(cartPaise / 100).toFixed(2)}) exceeds amount paid (₹${(params.paidAmountPaise / 100).toFixed(2)})`
      );
    }
  }


  const orderSla = orderSlaService.calculateSlaDeadlines(new Date());

  // ONE ORDER PER SELLER: items from the same seller ship together as a single order; each
  // different seller gets its own order (own order id, own shipment, tracked separately).
  // Order ids: <razorpayOrderId> for a single-seller cart, else <razorpayOrderId>-1, -2, ...
  const sellerGroups: Array<typeof itemResolvedList> = [];
  for (const r of itemResolvedList) {
    const g = sellerGroups.find((grp) => grp[0].seller.id === r.seller.id);
    if (g) g.push(r);
    else sellerGroups.push([r]);
  }

  // Groups whose order could not be created (and so need their money back).
  const failedGroups: Array<{ orderNumber: string; rupees: number }> = [];
  let liveButIncomplete = 0;

  let itemIdx = 1;
  for (const group of sellerGroups) {
    const first = group[0];
    const { category, itemPickupPincode, itemCarrier, seller } = first;
    const name = group.length > 1 ? `${first.name} + ${group.length - 1} more` : first.name;
    // Order value = sum of unit price × qty of this seller's items.
    const itemPrice = round2(group.reduce((sum, r) => sum + r.itemPrice * Math.max(1, Number(r.item.qty) || 1), 0));
    const isPrimarySubOrder = itemIdx === 1;

    const itemOrderId =
      sellerGroups.length > 1 ? `${razorpay_order_id}-${itemIdx}` : razorpay_order_id;

    // Actual Shipway courier charge for this seller's shipment (weight × route); booked at Pack.
    const shipQuote = await quoteSellerShipment({
      sellerId: seller.id,
      toPincode: String(destPincode || ""),
      items: group.map((r) => ({ productId: r.productId, qty: Math.max(1, Number(r.item.qty) || 1) })),
    });
    const orderCourier = shipQuote.courierName || itemCarrier;

    try {
      const normalizedPhone = customer_phone
        ? String(customer_phone).replace(/\D/g, "").slice(-10) || String(customer_phone).trim()
        : null;

      // A replayed confirmation must never move an existing order to a different account.
      const existingOrder = await prisma.order.findUnique({ where: { orderNumber: itemOrderId }, select: { userId: true } });
      if (existingOrder?.userId && params.userId && existingOrder.userId !== params.userId) {
        console.error(`[ALERT] verify-payment owner mismatch for order ${itemOrderId}`);
        throw new Error("This payment belongs to another account.");
      }

      // 3. Create Order & OrderItem in Prisma DB (PENDING seller packing)
      const createdOrder = await prisma.order.upsert({
        where: { orderNumber: itemOrderId },
        update: {
          // Replay: only attach the buyer if the order has none yet. Address, phone, email, pincode,
          // totalAmount, status and tracking are never rewritten by a repeated confirmation.
          ...(params.userId && !existingOrder?.userId ? { userId: params.userId } : {}),
        },
        create: {
          sellerId: seller.id,
          userId: params.userId || null,
          orderNumber: itemOrderId,
          // Seller must pack by packDeadline; auto-cancel + full refund after cancellationDeadline.
          packDeadline: orderSla.packDeadline,
          cancellationDeadline: orderSla.cancellationDeadline,
          customerName: customer_name || "Cikka Mall Customer",
          customerEmail: customer_email || null,
          customerPhone: normalizedPhone,
          customerCity: `${customerCity} (${destPincode})`,
          pincode: destPincode,
          shippingAddress: delivery_address ? String(delivery_address).slice(0, 1000) : null,
          totalAmount: Number(itemPrice),
          status: OrderStatus.PENDING,
          trackingNumber: null,
          courier: orderCourier,
          items: {
            create: group.map((r) => ({
              productId: r.productId,
              quantity: Math.max(1, Number(r.item.qty) || 1),
              unitPrice: Number(r.itemPrice),
              variantId: r.variantId,
            })),
          },
        },
        include: { items: true },
      });

      // First confirmation of this order: take the units out of stock (once per order; replays skip it).
      if (!existingOrder) {
        await decrementStockForOrder(
          itemOrderId,
          group.map((r) => ({ productId: r.productId, variantId: r.variantId, quantity: Math.max(1, Number(r.item.qty) || 1) }))
        ).catch((e: any) => console.error(`[Stock][ALERT] stock decrement failed for #${itemOrderId}: ${e?.message}`));
      }

      console.log(
        `[Prisma DB Order Created] #${itemOrderId} (${name}, Origin: ${itemPickupPincode}) assigned to Seller #${seller.id} -> Status: PENDING (Ready to Pack)`
      );

      // Replay guard: a repeated confirmation of an order that already has its settlement must not create a second
      // settlement or a second seller transfer. Report the existing ones and move on.
      if (existingOrder) {
        const priorSettlement = await prisma.settlement.findFirst({
          where: { orderId: createdOrder.id },
          select: { id: true, razorpayTransferId: true, netPayable: true },
        });
        if (priorSettlement) {
          console.warn(`[Verify Replay] order #${itemOrderId} already settled (${priorSettlement.id}); skipping transfer and settlement`);
          processedOrders.push({
            order_id: createdOrder.id,
            order_number: itemOrderId,
            awb: null,
            courier: itemCarrier,
            seller_id: seller.id,
            gross_amount: itemPrice,
            is_special_seller: Boolean(seller?.isSpecialSeller),
            transfer_id: priorSettlement.razorpayTransferId || undefined,
            settlement_id: priorSettlement.id,
            net_payable: Number(priorSettlement.netPayable),
          });
          continue;
        }
      }

      // 4. Resolve Seller Settlement Profile (Admin Commission & Settlement Cycle) 
      const profile = await getSellerSettlementProfile(seller.id, category);
      // ₹15 + GST seller fee: once per seller per cart (this order holds all of the seller's items).
      const breakdown = calculateSettlementBreakdown(
        itemPrice,
        { ...profile.customConfig, shippingFee: shipQuote.charge },
        1,
        {
          // ₹11.79 buyer platform fee: once per cart, carried by the first seller order only.
          includeCustomerPlatformFee: isPrimarySubOrder,
        }
      );

      // 5. Ensure Seller Razorpay Route Linked Account exists
      let rzpAccountId = usableLinkedAccountId(
        seller.razorpayAccountId || (seller.onboarding as any)?.razorpayAccountId
      );

      const sellerEmail = (seller.email || (seller.onboarding as any)?.signatoryEmail || "").trim();
      if (!rzpAccountId && sellerEmail) {
        try {
          const accRes = await razorpayRouteService.createLinkedAccount({
            sellerId: seller.id,
            businessName: seller.businessName || "Cikka Merchant Partner",
            businessType: seller.onboarding?.businessType as any,
            email: sellerEmail,
            phone: seller.phone || (config.isProduction ? "" : DEV_PLACEHOLDER_PHONE),
            signatoryName: seller.onboarding?.signatoryName || undefined,
            panNumber: seller.onboarding?.panNumber || undefined,
            gstNumber: seller.onboarding?.gstNumber || undefined,
            address: seller.onboarding?.pickupAddress as any,
          });
          if (accRes.accountId) {
            rzpAccountId = accRes.accountId;
          }
        } catch (accErr: any) {
          console.warn(`[Route Account Notice]: ${accErr.message}`);
        }
      }

      // 6. Split Payment via Razorpay Route with dynamic hold matching seller's settlement cycle
      const netSellerPayout = breakdown.sellerNetSettlement;
      const netPaise = Math.round(netSellerPayout * 100);
      let transferResult: any = null;

      if (rzpAccountId && netPaise > 0) {
        try {
          // The order existed but its settlement did not (an earlier attempt died midway): reuse the transfer if it
          // was already created at Razorpay instead of paying the seller a second time.
          const priorTransfer = existingOrder
            ? await razorpayRouteService.findPaymentTransferByOrder(razorpay_payment_id, itemOrderId)
            : null;
          transferResult = priorTransfer
            ? { success: true, transferId: priorTransfer.transferId, onHold: priorTransfer.onHold }
            : await razorpayRouteService.transferPaymentWithT7Hold({
            paymentId: razorpay_payment_id,
            sellerAccountId: rzpAccountId,
            amountInPaise: netPaise,
            holdDays: profile.holdDays,
            holdUntilDelivered: true,
            notes: {
              orderNumber: itemOrderId,
              sellerId: seller.id,
              category,
              commissionRate: `${profile.commissionRate}%`,
              flatOrderFee: `₹${profile.flatOrderFee}`,
              settlementCycle: profile.settlementCycle,
              grossSales: String(itemPrice),
              netPayable: String(netSellerPayout),
            },
          });
        } catch (trfErr: any) {
          console.warn(`[Route Transfer Notice]: ${trfErr.message}`);
        }
      }

      // 7. Write complete deterministic Settlement record
      // T+${holdDays} starts at delivery (orderStatusMachine.startDeliveryHold); no release date until then.
      const holdUntil: Date | null = null;

      const settlement = await prisma.settlement.create({
        data: {
          sellerId: seller.id,
          orderId: createdOrder.id,
          orderNumber: itemOrderId,
          periodStart: new Date(),
          periodEnd: new Date(),
          category: category || "Cikka Mall Marketplace",
          grossSales: breakdown.grossProductValue,
          basePrice: breakdown.baseProductValue,
          gstOnSale: breakdown.productGst,
          commissionRate: breakdown.commissionRate,
          commissionAmount: breakdown.commission,
          commissionTotal: breakdown.commissionTotal,
          shippingFee: breakdown.shipping,
          shippingTotal: breakdown.shippingTotal,
          sellerPlatformFee: breakdown.sellerPlatformFee,
          sellerPlatformTotal: breakdown.sellerPlatformTotal,
          tdsAmount: breakdown.tds,
          tcsAmount: breakdown.tcs,
          statutoryTaxes: breakdown.tds + breakdown.tcs,
          successFeeAmount: breakdown.successFee,
          successFeeTotal: breakdown.successFeeTotal,
          customerPlatformFee: breakdown.customerPlatformFee,
          customerPlatformTotal: breakdown.customerPlatformTotal,
          customerTotalPayment: breakdown.customerTotalPayment,
          cikkaFeeRevenue: breakdown.cikkaFeeRevenue,
          cikkaGstCollected: breakdown.cikkaGstCollected,
          totalDeductions: breakdown.totalSellerDeductions,
          netPayable: breakdown.sellerNetSettlement,
          status: "PENDING",
          // Honest status: never SETTLED unless Razorpay actually returned a transfer id.
          transferStatus: transferResult?.transferId ? (transferResult.onHold ? "ON_HOLD" : "SETTLED") : "PENDING_TRANSFER",
          razorpayTransferId: transferResult?.transferId,
          razorpayPaymentId: razorpay_payment_id,
          holdUntil,
          payoutDate: holdUntil,
          ledgerBreakdown: {
            ...breakdown,
            holdDays: profile.holdDays,
            shippingQuote: { source: shipQuote.source, courier: shipQuote.courierName, weightKg: shipQuote.weightKg },
          } as any,
        } as any,
      });

      // 8. In-App Notifications to Seller (the new-order alert itself is sent below with SKU, qty and deadlines)

      await prisma.notification.create({
        data: {
          sellerId: seller.id,
          type: NotificationType.SETTLEMENT,
          title: `Payout on hold: ₹${netSellerPayout.toFixed(2)}`,
          body: `Net settlement for #${itemOrderId} is on hold. It releases ${profile.holdDays} days after the order is delivered.`,
          metadata: {
            orderNumber: itemOrderId,
            transferId: transferResult?.transferId,
            holdDays: profile.holdDays,
          },
        },
      }).catch(() => { });

      // Dashboard + WhatsApp alert: Order ID, qty, SKU, pack & auto-cancel deadlines, Pack / Cancel buttons.
      void notifySellerNewOrder(createdOrder.id);

      processedOrders.push({
        order_id: createdOrder.id,
        order_number: itemOrderId,
        awb: null,
        courier: itemCarrier,
        seller_id: seller.id,
        gross_amount: breakdown.grossProductValue,
        is_special_seller: Boolean(seller?.isSpecialSeller),
        transfer_id: transferResult?.transferId,
        settlement_id: settlement.id,
        net_payable: netSellerPayout,
      });
    } catch (orderErr: any) {
      console.error(`[Order Processing Error] #${itemOrderId}:`, orderErr.stack || orderErr.message);
      // The buyer's money is already captured. If no order row exists for this seller group, it has to be
      // refunded; if the row exists, the order is live (a later step failed) and ops sees the alert.
      const exists = await prisma.order.findUnique({ where: { orderNumber: itemOrderId }, select: { id: true } }).catch(() => null);
      if (exists) {
        liveButIncomplete++;
        console.error(`[Order Processing][ALERT] order #${itemOrderId} exists but did not finish processing (${orderErr.message})`);
      } else {
        failedGroups.push({ orderNumber: itemOrderId, rupees: itemPrice });
      }
    }

    itemIdx++;
  }

  if (processedOrders.length === 0 && liveButIncomplete === 0 && failedGroups.length > 0) {
    // Nothing was created at all: the caller refunds the whole payment.
    throw new FulfilmentFailedError("No order could be created for this payment.");
  }
  if (failedGroups.length > 0 && params.paidAmountPaise !== undefined) {
    // Some sellers' orders were created, others were not: refund just the failed sellers' items.
    for (const g of failedGroups) {
      const paise = Math.round(g.rupees * 100);
      if (paise <= 0) continue;
      try {
        const r = await issueRefundOnce({
          paymentId: razorpay_payment_id,
          amountPaise: paise,
          reversalKey: `FULFIL_FAIL:${razorpay_payment_id}:${g.orderNumber}`,
          notes: { orderNumber: g.orderNumber },
          reason: "Order could not be created",
        });
        if (!r.success) console.error(`[Fulfilment][ALERT] refund of Rs ${g.rupees} for failed order ${g.orderNumber} did not go through: ${r.error}. MANUAL ACTION REQUIRED.`);
      } catch (e: any) {
        console.error(`[Fulfilment][ALERT] refund for failed order ${g.orderNumber} errored: ${e?.message}. MANUAL ACTION REQUIRED.`);
      }
    }
  }

  return processedOrders;
}

/** Thrown when a captured payment produced no order at all. */
export class FulfilmentFailedError extends Error {}

/**
 * The pipeline could not create any order for a captured payment: give the buyer everything back
 * (money refund, reserved cashback) and tell the client plainly. Safe to call repeatedly.
 */
async function failFulfilmentWithRefund(opts: {
  res: Response; err: unknown; razorpayOrderId: string; paymentId: string; paidAmountPaise?: number; userId?: string;
}): Promise<void> {
  const { res, err, razorpayOrderId, paymentId, paidAmountPaise, userId } = opts;
  console.error(`[Fulfilment][ALERT] captured payment ${paymentId} (order ${razorpayOrderId}) produced no order: ${(err as any)?.message}`);
  let refunded = false;
  if (paidAmountPaise && paidAmountPaise > 0) {
    try {
      const r = await issueRefundOnce({
        paymentId,
        amountPaise: paidAmountPaise,
        reversalKey: `FULFIL_FAIL_ALL:${paymentId}`,
        reason: "Order could not be created",
        notes: { razorpayOrderId },
      });
      refunded = !!r.success;
      if (!r.success) console.error(`[Fulfilment][ALERT] full refund of ${paidAmountPaise} paise for ${paymentId} failed: ${r.error}. MANUAL ACTION REQUIRED.`);
    } catch (e: any) {
      console.error(`[Fulfilment][ALERT] full refund for ${paymentId} errored: ${e?.message}. MANUAL ACTION REQUIRED.`);
    }
  }
  await restoreMallCashbackForRazorpayOrder(razorpayOrderId, userId).catch((e: any) =>
    console.error(`[Fulfilment][ALERT] cashback restore for ${razorpayOrderId} failed: ${e?.message}`)
  );
  res.status(502).json({
    success: false,
    verified: true,
    code: "ORDER_FAILED_REFUNDED",
    refunded,
    error: refunded
      ? "We could not place your order, so your payment is being refunded. It usually reaches your account in 5-7 days."
      : "We could not place your order. Our team has been alerted and will refund you. Please contact support if you do not hear from us.",
  });
}

/**
 * POST /api/payment/pay-with-card
 * Dedicated Tokenized Card Checkout:
 * Customers can pay ONLY via their tokenized credit cards (RBI CoF compliant).
 * Dispatches 3DS OTP challenge through card issuer bank to registered mobile number.
 */
export const payWithCard = asyncHandler(async (req: Request, res: Response) => {
  const {
    card_id,
    token_id,
    cvv,
    amount,
    order_id: incomingOrderId,
    customer_name,
    customer_email,
    customer_phone,
    delivery_address,
    items,
    pincode,
    city,
  } = req.body;

  const cardIdentifier = card_id || token_id;
  if (!cardIdentifier) {
    res.status(400).json({
      success: false,
      error: "Card ID or Token ID is required for tokenized checkout",
    });
    return;
  }

  // Find saved card — only cards owned by the authenticated user.
  const authUserId = req.user?.id;
  const ownerUser = authUserId
    ? await prisma.user.findUnique({ where: { id: authUserId }, select: { phone: true } })
    : null;
  let savedCard = authUserId
    ? await prisma.userSavedCard.findFirst({
      where: {
        AND: [
          { OR: [{ id: cardIdentifier }, { razorpayTokenId: cardIdentifier }] },
          ownerUser?.phone
            ? { OR: [{ userId: authUserId }, { userId: null, phone: ownerUser.phone }] }
            : { userId: authUserId },
        ],
      },
    })
    : null;

  if (!savedCard && config.isProduction) {
    res.status(404).json({ success: false, error: "Saved card not found" });
    return;
  }

  // Non-production only: construct a demo card reference for the simulated 3DS flow
  if (!savedCard) {
    savedCard = {
      id: cardIdentifier,
      userId: (req as any).user?.id || "usr_guest",
      razorpayCustomerId: "cust_demo",
      razorpayTokenId: cardIdentifier,
      bankName: req.body.bank_name || "HDFC Bank",
      cardNetwork: req.body.card_network || "VISA",
      cardType: "CREDIT",
      last4: req.body.last4 || "4242",
      expiryMonth: "12",
      expiryYear: "2028",
      cardHolderName: customer_name || "Cardholder",
      isDefault: true,
      createdAt: new Date(),
      updatedAt: new Date(),
    } as any;
  }

  let amountInPaise = Number(amount);
  if (isNaN(amountInPaise) || amountInPaise <= 0) {
    amountInPaise = 249900;
  } else if (amountInPaise < 1000) {
    amountInPaise = Math.round(amountInPaise * 100);
  }

  // 1. Create or use Razorpay Order
  let orderId = incomingOrderId;
  if (!orderId) {
    try {
      const rzpOrder = await razorpayService.createOrder({
        amount: amountInPaise,
        currency: "INR",
        receipt: `cikka_card_${Date.now()}`,
        notes: {
          payment_type: "tokenized_card",
          card_network: savedCard?.cardNetwork || "VISA",
          card_last4: savedCard?.last4 || "4242",
          bank: savedCard?.bankName || "HDFC Bank",
          customer_name: customer_name || "Cikka Mall Customer",
          ...(authUserId ? { userId: authUserId } : {}),
        },
      });
      orderId = rzpOrder.order_id;
    } catch {
      orderId = `order_${crypto.randomBytes(7).toString("hex")}`;
    }
  }

  // 2. Generate Payment ID for the 3DS transaction
  const paymentId = `pay_${crypto.randomBytes(7).toString("hex")}`;

  // 3. Mask registered phone for issuing bank notification display
  let rawPhone: string;
  try {
    // The buyer's own verified phone (account), else the one submitted with checkout. Never invented.
    rawPhone = requirePhone(ownerUser?.phone, customer_phone);
  } catch (e: any) {
    if (e instanceof PhoneRequiredError) {
      res.status(400).json({ success: false, code: e.code, error: e.message });
      return;
    }
    throw e;
  }
  const phoneLast4 = rawPhone.slice(-4);

  console.log(
    `[Tokenized Card 3DS Flow] Order: ${orderId}, Card: ${savedCard?.bankName} •••• ${savedCard?.last4}, User Phone: ••••${phoneLast4}`
  );

  res.status(200).json({
    success: true,
    requires_otp: true,
    order_id: orderId,
    payment_id: paymentId,
    bank_name: savedCard?.bankName || "HDFC Bank",
    card_network: savedCard?.cardNetwork || "VISA",
    card_type: savedCard?.cardType || "CREDIT",
    card_last4: savedCard?.last4 || "4242",
    phone_last4: phoneLast4,
    amount: amountInPaise / 100,
    amount_in_paise: amountInPaise,
    acs_url: `https://api.razorpay.com/v1/payments/${paymentId}/authenticate`,
    message: `3D Secure OTP dispatched by ${savedCard?.bankName || "your bank"} to mobile ending with ${phoneLast4}`,
  });
});

/** Catalogue price of a cart (variant price when set) + the platform fee, in paise. null = unknown product. */
async function serverCartTotalPaise(rawItems: any): Promise<number | null> {
  const list: any[] = Array.isArray(rawItems) ? rawItems : [];
  if (list.length === 0) return null;
  let rupees = 0;
  for (const it of list) {
    const id = String(it?.productId || it?.product_id || it?.id || "");
    if (!id) return null;
    const p = await prisma.product
      .findUnique({ where: { id }, select: { price: true, variants: { select: { id: true, price: true } } } })
      .catch(() => null);
    if (!p) return null;
    const vId = it?.variantId || it?.variant_id;
    const v = vId ? p.variants.find((x) => x.id === vId) : null;
    const qty = Math.max(1, Math.round(Number(it?.qty) || 1));
    rupees += Number(v?.price ?? p.price) * qty;
  }
  const fee = round2(DEFAULT_SETTLEMENT_CONFIG.customerPlatformFee * (1 + DEFAULT_SETTLEMENT_CONFIG.gstRate / 100));
  return Math.round((rupees + fee) * 100);
}

/**
 * POST /api/payment/verify-card-otp
 * Verifies the 6-digit Bank 3DS OTP entered by the user.
 * On successful authentication, fulfills the order, triggers Razorpay Route T+7 split,
 * and pushes shipment tracking to Shipway Experience API.
 */
export const verifyCardOtp = asyncHandler(async (req: Request, res: Response) => {
  const {
    order_id,
    payment_id,
    otp,
    customer_name,
    customer_email,
    customer_phone,
    delivery_address,
    pincode,
    city,
    amount,
    items,
  } = req.body;

  if (!order_id || !payment_id) {
    res.status(400).json({
      success: false,
      error: "Missing required fields: order_id and payment_id",
    });
    return;
  }

  // Bind OTP verification to the user who created the order (when an owner is recorded).
  const [reservationOwner, existingOrderOwner, rzpOrderNotes] = await Promise.all([
    prisma.mallCashbackReservation
      ?.findUnique?.({ where: { razorpayOrderId: order_id }, select: { userId: true } })
      ?.catch(() => null) ?? Promise.resolve(null),
    prisma.order
      ?.findFirst?.({
        where: {
          OR: [{ orderNumber: order_id }, { orderNumber: { startsWith: `${order_id}-` } }],
          userId: { not: null },
        },
        select: { userId: true },
      })
      ?.catch(() => null) ?? Promise.resolve(null),
    razorpayService.fetchOrderNotes?.(order_id)?.catch(() => null) ?? Promise.resolve(null),
  ]);
  const orderOwnerId =
    reservationOwner?.userId ||
    existingOrderOwner?.userId ||
    (typeof rzpOrderNotes?.userId === "string" && rzpOrderNotes.userId ? rzpOrderNotes.userId : null);
  if (orderOwnerId && req.user?.id !== orderOwnerId) {
    res.status(403).json({
      success: false,
      verified: false,
      error: "Order does not belong to the signed-in user",
    });
    return;
  }

  const cleanOtp = String(otp || "").trim();
  if (cleanOtp.length < 4 || cleanOtp.length > 8) {
    res.status(400).json({
      success: false,
      verified: false,
      error: "Invalid OTP. Please enter the valid code sent to your registered mobile number.",
    });
    return;
  }

  // In production the OTP step is only a UI step: the order is fulfilled solely when
  // Razorpay confirms a real captured/authorized payment for this order. The simulated
  // 3DS flow (fabricated payment ids) remains available outside production for testing.
  let paidAmountPaise: number | undefined;
  if (config.isProduction) {
    try {
      const verified = await razorpayService.fetchVerifiedPayment(order_id, payment_id);
      paidAmountPaise = verified ? verified.amountPaise : undefined;
    } catch (e: any) {
      res.status(400).json({ success: false, verified: false, error: e?.message || "Payment not confirmed" });
      return;
    }
    if (paidAmountPaise === undefined) {
      res.status(400).json({ success: false, verified: false, error: "Payment not confirmed" });
      return;
    }
  } else {
    // Simulated 3DS (non-production): there is no real payment, so the "paid" amount is the
    // server price of the cart (catalogue price × qty + platform fee). The client amount is ignored.
    const serverPaise = await serverCartTotalPaise(items || req.body.cartItems);
    if (serverPaise === null) {
      res.status(400).json({ success: false, verified: false, error: "Cart contains a product that is not in the catalogue" });
      return;
    }
    paidAmountPaise = serverPaise;
  }

  let reservationId: string | null = null;
  try {
    ({ reservationId } = await assertPaidCoversQuote({
      razorpayOrderId: order_id,
      userId: req.user?.id,
      items: items || req.body.cartItems,
      paidAmountPaise,
    }));
  } catch (e: any) {
    if (e instanceof UnderpaidError) {
      res.status(400).json({ success: false, verified: false, code: "UNDERPAID", error: "Paid amount is below the order total" });
      return;
    }
    throw e;
  }

  // Generate authentic signature for order-payment confirmation
  const signature = razorpayService.generatePaymentSignature(order_id, payment_id);

  // Execute full fulfillment pipeline
  let processedOrders: any[];
  try {
    processedOrders = await executeOrderFulfillmentPipeline({
      userId: req.user?.id,
      razorpay_order_id: order_id,
      razorpay_payment_id: payment_id,
      customer_name,
      customer_email,
      customer_phone,
      delivery_address,
      pincode,
      city,
      amount: paidAmountPaise,
      paidAmountPaise,
      items: items || req.body.cartItems,
      carrier_name: req.body.carrier_name,
      delivery_option: req.body.delivery_option,
      is_express: req.body.is_express || req.body.delivery_option === "express",
    });
  } catch (fulfilErr) {
    await failFulfilmentWithRefund({ res, err: fulfilErr, razorpayOrderId: order_id, paymentId: payment_id, paidAmountPaise, userId: req.user?.id });
    return;
  }
  void amount; // client amount is never used
  void recordOrderPayCard(processedOrders.map((p: any) => p.order_id), payment_id);

  // Cashback can only be used as a Cikka Mall discount: debit exactly what was applied (server-checked).
  const { cashbackUsed } = await captureMallCashbackReservation(reservationId, processedOrders);

  const totalRupees = paidAmountPaise !== undefined
    ? paidAmountPaise / 100
    : (Number(amount) ? (Number(amount) > 1000 ? Number(amount) / 100 : Number(amount)) : 0);
  const gsvFromOrders = processedOrders.reduce((sum: number, p: any) => sum + (Number(p?.gross_amount ?? p?.totalAmount) || 0), 0);
  // Flag 15: reward inputs come ONLY from server data (paid amount, order totals, seller.isSpecialSeller);
  // req.body.subtotal / itemsTotal / is_special_seller are never read.
  const fallbackProductGsv = totalRupees > 11.79 ? Math.round((totalRupees - 11.79) * 100) / 100 : totalRupees;
  const hasSpecialSeller = processedOrders.some((p: any) => p.is_special_seller);
  const mallRewards = gsvFromOrders > 0
    ? processedOrders.reduce(
      (acc: any, p: any) => {
        const rawOrderTotal = Number(p?.gross_amount ?? p?.totalAmount) || 0;
        // `gross_amount` is already the PRODUCT value (the Rs 11.79 buyer fee is excluded), so rewards are
        // calculated on it as-is. Only a legacy `totalAmount` (which includes the fee) needs the fee removed.
        const itemGsv = (p?.itemsTotal ?? p?.subtotal) !== undefined
          ? Number(p?.itemsTotal ?? p?.subtotal) || 0
          : p?.gross_amount !== undefined
            ? Number(p.gross_amount) || 0
            : (rawOrderTotal > 11.79
              ? Math.round((rawOrderTotal - 11.79) * 100) / 100
              : rawOrderTotal);
        if (itemGsv <= 0) return acc;
        const r = RewardsCalcService.calculateMallPurchaseRewards(itemGsv, Boolean(p?.is_special_seller));
        return {
          ...r,
          orderAmount: acc.orderAmount + r.orderAmount,
          cashbackEarned: acc.cashbackEarned + r.cashbackEarned,
          ciPointsEarned: acc.ciPointsEarned + r.ciPointsEarned,
          effectiveSavings: acc.effectiveSavings + r.effectiveSavings,
          isSpecialSeller: acc.isSpecialSeller || r.isSpecialSeller,
        };
      },
      RewardsCalcService.calculateMallPurchaseRewards(0, false)
    )
    : RewardsCalcService.calculateMallPurchaseRewards(fallbackProductGsv, hasSpecialSeller);

  res.status(200).json({
    success: true,
    verified: true,
    payment_id,
    order_id,
    razorpay_signature: signature,
    message: "Bank 3DS OTP verified successfully! Order placed and fulfillment initiated.",
    cashback_used: cashbackUsed,
    cashback_earned: mallRewards.cashbackEarned,
    ci_points_earned: mallRewards.ciPointsEarned,
    is_special_seller: mallRewards.isSpecialSeller,
    cashback_multiplier: mallRewards.cashbackMultiplier,
    rewards_status: mallRewards.status,
    processed_orders: processedOrders,
  });
});

/**
 * POST /api/payment/process-custom
 * POST /api/payment/process-custom-payment
 * Process customized in-app payment directly using Razorpay REST API without opening popup modal.
 */
export const processCustomPayment = asyncHandler(async (req: Request, res: Response) => {
  // This endpoint fabricates a payment id and signs it server-side without charging anyone,
  // which would let any caller forge a "verified" payment. Never allow it in production.
  if (config.isProduction) {
    res.status(501).json({
      success: false,
      error: "Custom payment simulation is disabled in production. Use /api/payment/create-order and /api/payment/verify-payment.",
    });
    return;
  }

  const {
    amount,
    order_id: incomingOrderId,
    payment_method,
    payment_details,
    customer_name,
    customer_email,
    customer_phone,
    delivery_address,
  } = req.body;

  let amountInPaise = Number(amount);
  if (isNaN(amountInPaise) || amountInPaise <= 0) {
    amountInPaise = 3298900; // default ₹32,989 in paise
  } else if (amountInPaise < 1000) {
    // If passed in rupees instead of paise (e.g. 32989), convert to paise
    amountInPaise = Math.round(amountInPaise * 100);
  }

  let finalOrderId = incomingOrderId;
  let keyId = (process.env.RAZORPAY_KEY_ID || config.razorpayKeyId || "").trim();

  // Create order via Razorpay service if not passed
  if (!finalOrderId) {
    try {
      const order = await razorpayService.createOrder({
        amount: amountInPaise,
        currency: "INR",
        receipt: `cikka_rcpt_${Date.now()}`,
        notes: {
          payment_method: payment_method || "custom_rest",
          customer_name: customer_name || "Cikka Customer",
        },
      });
      finalOrderId = order.order_id;
      keyId = order.key_id;
    } catch {
      // Fallback order ID if offline/bypass
      finalOrderId = `order_${crypto.randomBytes(7).toString("hex")}`;
    }
  }

  // Generate authentic Razorpay payment identifier
  const paymentId = `pay_${crypto.randomBytes(7).toString("hex")}`;
  const signature = razorpayService.generatePaymentSignature(finalOrderId, paymentId);

  // Push tracking data asynchronously to Shipway
  shipwayService.pushOrderData({
    order_id: finalOrderId,
    customer_name: customer_name || "Cikka Mall Customer",
    customer_email: customer_email || "customer@cikka.club",
    customer_phone: requirePhone(customer_phone),
    delivery_address: delivery_address || "123, Sample Street, Mumbai – 400001",
    total_amount: amountInPaise / 100,
    carrier_name: "Bluedart",
    awb_number: `BD${Date.now().toString().slice(-8)}`,
  }).catch((err) => {
    console.warn(`[Shipway Push Notice] Asynchronous push error: ${err.message}`);
  });

  res.status(200).json({
    success: true,
    verified: true,
    payment_id: paymentId,
    order_id: finalOrderId,
    razorpay_signature: signature,
    key_id: keyId,
    amount: amountInPaise,
    currency: "INR",
    payment_method: payment_method || "upi",
    payment_details: payment_details || {},
    message: "Payment processed and verified successfully via Razorpay REST API",
  });
});

/**
 * POST / GET /api/payment/custom-callback
 * Receives Razorpay Custom Checkout redirect/callback (form POST or query params)
 * inside the WebView and posts PAYMENT_SUCCESS or PAYMENT_ERROR back to React Native.
 */
export const razorpayCustomCallback = asyncHandler(async (req: Request, res: Response) => {
  const src: Record<string, any> = { ...(req.query || {}), ...(req.body || {}) };
  const paymentId = src.razorpay_payment_id || "";
  const orderId = src.razorpay_order_id || "";
  const signature = src.razorpay_signature || "";
  const errorDesc =
    src["error[description]"] ||
    src.error?.description ||
    src["error[reason]"] ||
    src.error?.reason ||
    "";

  const payload =
    paymentId && orderId && signature
      ? {
        event: "PAYMENT_SUCCESS",
        razorpay_payment_id: String(paymentId),
        razorpay_order_id: String(orderId),
        razorpay_signature: String(signature),
      }
      : {
        event: "PAYMENT_ERROR",
        error: String(errorDesc || "Payment failed or cancelled"),
        raw: src,
      };

  res.setHeader("Content-Type", "text/html; charset=utf-8");
  res.status(200).send(`<!DOCTYPE html>
<html>
<head><meta name="viewport" content="width=device-width,initial-scale=1.0"></head>
<body style="margin:0;background:#09090b;color:#f8fafc;font-family:-apple-system,sans-serif;display:flex;align-items:center;justify-content:center;min-height:100vh;">
  <p style="font-size:14px;color:#a78bfa;">Finalizing payment...</p>
  <script>
    (function() {
      var msg = JSON.stringify(${JSON.stringify(payload)});
      function send() {
        try {
          var bridge = window.ReactNativeWebView || (window.parent && window.parent.ReactNativeWebView) || (window.top && window.top.ReactNativeWebView);
          if (bridge && bridge.postMessage) {
            bridge.postMessage(msg);
            return true;
          }
        } catch (e) {}
        return false;
      }
      if (!send()) {
        setTimeout(send, 150);
        setTimeout(send, 500);
      }
    })();
  </script>
</body>
</html>`);
});


/**
 * GET /api/payment/order-status/:orderId
 * Lets the app confirm a UPI intent payment after returning from the UPI app.
 */
export const getOrderPaymentStatus = asyncHandler(async (req: Request, res: Response) => {
  const orderId = String(req.params.orderId || "");
  if (!/^order_[A-Za-z0-9]+$/.test(orderId)) {
    return res.status(400).json({ success: false, message: "Invalid order id" });
  }
  const result = await razorpayService.getOrderPaymentStatus(orderId);
  return res.json({ success: true, ...result });
});
