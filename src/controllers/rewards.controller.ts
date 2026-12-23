import crypto from "crypto";
import { healJoinerBonus } from "../services/profileCompletion.service";
import { Request, Response } from "express";
import { razorpayService } from "../services/razorpay.service";
import { recordOrderPayCard } from "../services/orderPayCard.service";
import { razorpayRouteService, usableLinkedAccountId } from "../services/razorpayRoute.service";
import { calculateSettlementBreakdown } from "../services/settlementCalculator.service";
import { getSellerSettlementProfile } from "../services/settlement.service";
import { shipwayService } from "../services/shipway.service";
import { quoteSellerShipment } from "../services/shippingQuote.service";
import { walletService } from "../services/wallet.service";
import { asyncHandler } from "../utils/asyncHandler";
import { prisma } from "../config/prisma";
import { orderSlaService } from "../services/order-sla.service";
import { decrementStockForOrder } from "../services/stock.service";
import { recordPaymentIntent } from "../services/paymentIntent.service";
import { issueRefundOnce } from "../services/refundClaim.service";
import { notifySellerNewOrder } from "../services/sellerOrderOps.service";
import { OrderStatus, NotificationType, WalletTxType } from "../generated/prisma/client";
import { RewardsCalcService } from "../services/rewardsCalc.service";
import { config } from "../config/env";
import { CheckoutError } from "../services/checkoutGuard.service";
import { DEV_PLACEHOLDER_PHONE, PhoneRequiredError, requirePhone } from "../utils/buyerPhone";
import { attemptCcartTransfer, buildCostLedger } from "../services/ccartPayout.service";

export interface RedemptionLine {
  productId: string;
  variantId: string | null;
  name: string;
  qty: number;
  unitValue: number;
  lineValue: number;
  unitPoints: number;
  linePoints: number;
  sellerId: string;
  isSpecialSeller: boolean;
}

export interface RedemptionTerms {
  /** First product (kept for older callers / Razorpay notes). */
  productId: string;
  name: string;
  /** Total product value of the cart (₹). */
  value: number;
  /** Total CI Points for the cart. */
  points: number;
  lines: RedemptionLine[];
  /** Binds the Razorpay fee order to exactly these lines. */
  cartHash: string;
}

const MAX_REDEMPTION_LINES = 20;
const MAX_REDEMPTION_QTY = 10;

/** Cart lines from the request: `items[]`, or the legacy single `productId`. */
function readRedemptionItems(body: any): { productId: string; variantId: string | null; qty: number }[] {
  const raw = Array.isArray(body?.items) && body.items.length > 0
    ? body.items
    : [{ productId: body?.productId || body?.product_id, variantId: body?.variantId || body?.variant_id, qty: 1 }];
  const merged = new Map<string, { productId: string; variantId: string | null; qty: number }>();
  for (const it of raw.slice(0, MAX_REDEMPTION_LINES)) {
    const productId = String(it?.productId || it?.product_id || "").trim();
    if (!productId) continue;
    const variantId = it?.variantId || it?.variant_id ? String(it.variantId || it.variant_id) : null;
    const qty = Math.max(1, Math.min(MAX_REDEMPTION_QTY, Math.floor(Number(it?.qty) || 1)));
    const key = `${productId}:${variantId || ""}`;
    const prev = merged.get(key);
    merged.set(key, { productId, variantId, qty: Math.min(MAX_REDEMPTION_QTY, (prev?.qty || 0) + qty) });
  }
  return [...merged.values()];
}

/**
 * Server-authoritative C-Cart terms for the whole cart: values from the Product table (variant
 * price when set), points per unit = ceil(6 × (1 − seller commission) × value), × qty.
 * Client-supplied values / points are ignored.
 */
async function priceRedemption(body: any): Promise<RedemptionTerms> {
  const items = readRedemptionItems(body);
  if (items.length === 0) throw new Error("productId is required");
  const products = await prisma.product.findMany({
    where: { id: { in: [...new Set(items.map((i) => i.productId))] } },
    select: {
      id: true,
      name: true,
      price: true,
      status: true,
      stockQty: true,
      weightGrams: true,
      sellerId: true,
      variants: { select: { id: true, price: true, stockQty: true } },
      seller: { select: { isSpecialSeller: true, isSuspended: true } },
    },
  });
  const byId = new Map(products.map((p) => [p.id, p]));
  const lines: RedemptionLine[] = items.map((it) => {
    const p = byId.get(it.productId);
    if (!p || p.status !== "ACTIVE" || !p.seller || p.seller.isSuspended) {
      throw new CheckoutError("PRODUCT_UNAVAILABLE", "This reward product is no longer available.");
    }
    const variant = it.variantId ? p.variants.find((v) => v.id === it.variantId) : null;
    if (it.variantId && !variant) throw new CheckoutError("PRODUCT_UNAVAILABLE", "This reward product option is no longer available.");
    const stock = Number(variant ? variant.stockQty : p.stockQty);
    if (!(stock >= it.qty)) throw new CheckoutError("PRODUCT_UNAVAILABLE", stock > 0 ? `Only ${stock} of "${p.name}" left in stock.` : `"${p.name}" is out of stock.`);
    if (config.isProduction && !(Number(p.weightGrams) > 0)) {
      console.error(`[C-Cart][ALERT] product ${p.id} has no weight; shipping cannot be quoted.`);
      throw new CheckoutError("PRODUCT_WEIGHT_MISSING", "This reward can't be shipped right now. Please try again later.");
    }
    const unitValue = Number(variant?.price ?? p.price);
    if (!(unitValue > 0)) throw new Error("Reward product has no valid price");
    const isSpecialSeller = Boolean(p.seller?.isSpecialSeller); // tier belongs to the seller, not the SKU
    const unitPoints = RewardsCalcService.calculateSellerProductPointsRequired(unitValue, isSpecialSeller);
    return {
      productId: p.id,
      variantId: variant?.id || null,
      name: p.name,
      qty: it.qty,
      unitValue,
      lineValue: Math.round(unitValue * it.qty * 100) / 100,
      unitPoints,
      linePoints: unitPoints * it.qty,
      sellerId: p.sellerId,
      isSpecialSeller,
    };
  });
  const cartHash = crypto
    .createHash("sha256")
    .update(JSON.stringify(lines.map((l) => [l.productId, l.variantId, l.qty])))
    .digest("hex")
    .slice(0, 32);
  return {
    productId: lines[0].productId,
    name: lines.length === 1 ? lines[0].name : `${lines[0].name} + ${lines.length - 1} more`,
    value: Math.round(lines.reduce((s, l) => s + l.lineValue, 0) * 100) / 100,
    points: lines.reduce((s, l) => s + l.linePoints, 0),
    lines,
    cartHash,
  };
}

/**
 * Confirm-time checks shared by confirm-redemption and the card-OTP flow.
 * Production: the payment must be real (captured/authorized, INR, this order), cover the
 * fee, and the order's server-set notes must belong to this user and product.
 * Returns the server-priced terms.
 */
async function resolveConfirmedRedemption(
  req: Request,
  orderId: string,
  paymentId: string
) {
  const terms = await priceRedemption(req.body);
  if (config.isProduction) {
    const verified = await razorpayService.fetchVerifiedPayment(orderId, paymentId);
    if (!verified) throw new Error("Payment not confirmed");
    if (verified.amountPaise < redemptionFeePaise()) throw new Error("Platform fee not fully paid");
    if (verified.method !== "upi" && verified.method !== "card") {
      await razorpayService
        .refundPayment(paymentId, verified.amountPaise)
        .catch((e: any) => console.warn(`[C-Cart] refund of non-UPI/card fee ${paymentId} failed: ${e.message}`));
      throw new Error("C-Cart fee can only be paid by UPI or card. Your payment has been refunded.");
    }
    const notes = await razorpayService.fetchOrderNotes(orderId);
    const sameCart = notes.cart_hash ? notes.cart_hash === terms.cartHash : notes.product_id === terms.productId;
    if (notes.user_id !== req.user!.id || !sameCart) {
      throw new Error("Payment does not match this redemption");
    }
  }
  return terms;
}

/** Fee the customer must pay for a redemption, in paise. */
function redemptionFeePaise(): number {
  return Math.round(11.79 * 100);
}


/**
 * GET /api/rewards/balance
 * GET /api/rewards/user/balance
 * Returns the current authenticated or looked-up user's CI Points balance and wallet balance.
 */
export const getUserRewardBalance = asyncHandler(async (req: Request, res: Response) => {
  // Authenticated user's real wallet only (never a ?phone= lookup or a default balance).
  await healJoinerBonus(req.user!.id);
  const balance = await walletService.getBalance(req.user!.id);
  // Spendable balances live in the Main Account; Rewards Wallet balances must be withdrawn first.
  const ciPoints = balance.mainCiPoints;
  const cashbackBalance = balance.mainCashRupees;

  res.status(200).json({
    success: true,
    ci_points: ciPoints,
    cashback_balance: cashbackBalance,
    main: { ciPoints: balance.mainCiPoints, cashPaise: balance.mainCashPaise },
    wallet: { ciPoints: balance.ciPoints, cashPaise: balance.cashPaise },
  });
});

/**
 * POST /api/rewards/initiate-redemption
 * Step 1: Customer selects physical product to redeem with CI Points.
 * Validates points balance against product points requirement.
 * Creates Razorpay PG Order:
 *   • ₹11.79 Platform Fee
 */
export const initiateRedemption = asyncHandler(async (req: Request, res: Response) => {
  const {
    productId,
    productName = "Cikka Curated Reward",
    productValue = 1000, // In Rupees (e.g. ₹1,000)
    pointsRequired = 1000,
    customerName,
    customerEmail,
    customerPhone,
    delivery_option,
  } = req.body;

  void productValue; void pointsRequired; void customerPhone; // client values are not trusted

  void productId;
  let terms: RedemptionTerms;
  try {
    terms = await priceRedemption(req.body);
  } catch (e: any) {
    res.status(e?.httpStatus || 400).json({ success: false, ...(e?.code ? { code: e.code } : {}), error: e?.message || "Invalid reward product" });
    return;
  }
  const numProductValue = terms.value;
  const numPointsRequired = terms.points;

  // Validate CI Points balance against the authenticated user's real wallet
  {
    const userBalance = (await walletService.getBalance(req.user!.id)).mainCiPoints;
    if (userBalance < numPointsRequired) {
      res.status(400).json({
        success: false,
        error: "points doesnt match the require CI points",
        current_ci_points: userBalance,
        required_ci_points: numPointsRequired,
        shortfall: numPointsRequired - userBalance,
      });
      return;
    }
  }

  // Platform Fee Math: Fixed ₹9.99 + 18% GST (₹1.80) = ₹11.79
  const platformFeeBase = 9.99;
  const platformFeeGst = 1.8;
  const customerPayableRupees = 11.79;
  const customerPayablePaise = Math.round(customerPayableRupees * 100);

  const receipt = `rw_rcpt_${Date.now()}`;
  const rzpOrder = await razorpayService.createOrder({
    amount: customerPayablePaise,
    currency: "INR",
    receipt,
    notes: {
      type: "REWARDS_STORE_PLATFORM_FEE",
      product_name: String(terms.name || productName).slice(0, 40),
      product_id: terms.productId,
      cart_hash: terms.cartHash,
      item_count: String(terms.lines.length),
      user_id: req.user!.id,
      product_value: String(numProductValue),
      points_required: String(numPointsRequired),
      customer_name: customerName || "Cikka Member",
    },
  });

  await recordPaymentIntent({
    razorpayOrderId: rzpOrder.order_id,
    userId: req.user!.id,
    kind: "CCART",
    amountPaise: customerPayablePaise,
    meta: { pointsRequired: numPointsRequired },
  });

  res.status(200).json({
    success: true,
    message: "Rewards redemption order initiated. Proceed with customer authorization.",
    order_id: rzpOrder.order_id,
    amount: customerPayablePaise,
    amount_in_rupees: customerPayableRupees,
    currency: "INR",
    key_id: rzpOrder.key_id,
    product_value: numProductValue,
    points_required: numPointsRequired,
    lines: terms.lines.map((l) => ({
      product_id: l.productId,
      variant_id: l.variantId,
      qty: l.qty,
      unit_value: l.unitValue,
      unit_points: l.unitPoints,
      line_points: l.linePoints,
    })),
    platform_fee_breakdown: {
      base_fee: platformFeeBase,
      gst_18: platformFeeGst,
      platform_fee_total: 11.79,
      total_payable: customerPayableRupees,
    },
  });
});

/**
 * Shared redemption execution pipeline:
 * Deducts exact Y points, allocates Cikka treasury payout on T+7 hold,
 * records settlement with 100% Cikka retained platform revenue,
 * and pushes shipment to Shipway.
 */
async function executeRedemptionFulfillment(params: {
  order_id: string;
  payment_id: string;
  /** Server-priced cart lines; each seller fulfils its own lines. */
  lines: RedemptionLine[];
  /** Catalogue product being redeemed (first line). */
  product_id: string;
  product_name: string;
  product_value: number;
  points_burned: number;
  customer_name: string;
  customer_email: string;
  customer_phone: string;
  delivery_address: string;
  pincode: string;
  city: string;
  carrier_name?: string;
  category?: string;
  authenticatedUserId?: string | null;
}) {
  const {
    order_id,
    payment_id,
    product_id,
    product_name = "Cikka Rewards Store Product",
    product_value = 1000,
    points_burned = 1000,
    customer_name = "Cikka Member",
    customer_email = "",
    customer_phone = "",
    delivery_address = "",
    pincode = "",
    city = "",
    carrier_name = "",
    category = "Rewards",
    authenticatedUserId = null,
  } = params;

  // Real buyer address only (no sample address / default pincode). Checked BEFORE points are burned.
  const cleanPhone = String(customer_phone || "").replace(/\D/g, "").slice(-10);
  const cleanPincode = String(pincode || "").trim();
  if (!/^[6-9]\d{9}$/.test(cleanPhone) || !/^\d{6}$/.test(cleanPincode) || !String(delivery_address).trim()) {
    throw new Error("A valid delivery address, 6-digit pincode and 10-digit mobile number are required.");
  }

  const numProductValue = Number(product_value) || 1000;
  const numPointsBurned = Number(points_burned) || numProductValue;
  const customerFeePaid = 11.79;

  // 1. Debit CI Points from the authenticated user's ledger BEFORE fulfilment (fail closed).
  //    Idempotency is keyed by the Razorpay order, so replaying confirm with the same
  //    payment can never create a second order or burn/charge twice.
  if (!authenticatedUserId) {
    throw new Error("Authentication required");
  }
  const walletDebitResult = await walletService.debitPoints(
    authenticatedUserId,
    numPointsBurned,
    WalletTxType.REDEEM_REWARD,
    {
      razorpayPaymentId: payment_id,
      description: `Rewards Store redemption: ${product_name}`,
      idempotencyKey: `REDEEM_REWARD:${order_id}`,
      pool: "MAIN",
    }
  );
  if (walletDebitResult.duplicate) {
    throw new Error("This redemption has already been processed");
  }

  // Any failure before ANY order exists gives the points back to MAIN (idempotent key); if an order
  // was already created we never refund (that would be free goods): alert for manual handling.
  try {
    // 2. One order per seller (a C-Cart can hold products from several sellers).
    const bySeller = new Map<string, RedemptionLine[]>();
    for (const l of params.lines) bySeller.set(l.sellerId, [...(bySeller.get(l.sellerId) || []), l]);
    // Razorpay fee/tax on the Rs11.79 payment (best effort; attributed to the first seller's ledger).
    const paymentFeeTax = await razorpayRouteService.fetchPaymentFeeTax(params.payment_id).catch(() => null);
    const created: { finalOrderId: string; redemptionId: string; netSellerPayout: number; cikkaFee: number; transferId?: string; settlementId: string; holdUntil: Date | null }[] = [];
    let sellerIdx = 0;
    for (const [sellerId, sellerLines] of bySeller) {
      // 2. Generate Primary Identifiers
      const randSuffix = Math.floor(100000 + Math.random() * 900000);
      const finalOrderId = `ORD-RW-${randSuffix}`;
      const redemptionId = `RDM-${randSuffix}`;
      const generatedAwb = `AWB-${Math.floor(10000000 + Math.random() * 90000000)}`;

      // 3. This seller's lines go to this seller's dashboard.
      const seller = await prisma.seller.findUnique({ where: { id: sellerId }, include: { onboarding: true } });
      if (!seller) {
        throw new Error("This reward product has no seller assigned.");
      }
      const orderValue = Math.round(sellerLines.reduce((s, l) => s + l.lineValue, 0) * 100) / 100;
      const orderPoints = sellerLines.reduce((s, l) => s + l.linePoints, 0);

      // Actual Shipway courier charge for this seller's shipment (weight × route); booked at Pack.
      const shipQuote = await quoteSellerShipment({
        sellerId: seller.id,
        toPincode: cleanPincode,
        items: sellerLines.map((l) => ({ productId: l.productId, qty: l.qty })),
      });

      // 4. Create Order & OrderItem in Prisma DB (Marked as Rewards Store, Prepaid by Cikka, PENDING packing)
      const rewardSla = orderSlaService.calculateSlaDeadlines(new Date());
      const dbOrder = await prisma.order.create({
        data: {
          sellerId: seller.id,
          userId: authenticatedUserId,
          customerPhone: cleanPhone,
          customerEmail: customer_email || null,
          orderNumber: finalOrderId,
          packDeadline: rewardSla.packDeadline,
          cancellationDeadline: rewardSla.cancellationDeadline,
          pincode: cleanPincode,
          shippingAddress: String(delivery_address).trim(),
          customerName: `${customer_name} (${redemptionId})`,
          customerCity: `${city} (${pincode})`,
          totalAmount: orderValue,
          status: OrderStatus.PENDING,
          // C-Cart: never returnable or exchangeable (returns.controller enforces this).
          isPointsRedemption: true,
          trackingNumber: null,
          courier: shipQuote.courierName || carrier_name || "Standard Delivery",
          items: {
            create: sellerLines.map((l) => ({
              productId: l.productId,
              quantity: l.qty,
              unitPrice: l.unitValue,
            })),
          },
        },
        include: { items: true },
      });

      // Decrement product/variant stock once per C-Cart order (replays skip via webhook_events marker).
      await decrementStockForOrder(
        finalOrderId,
        sellerLines.map((l) => ({ productId: l.productId, variantId: l.variantId, quantity: l.qty }))
      ).catch((e: any) => console.error(`[Stock][ALERT] C-Cart stock decrement failed for #${finalOrderId}: ${e?.message}`));

      // Primary Card scoring: extra count only (C-Cart fee paid by card); best effort, no effect on payout.
      void recordOrderPayCard([dbOrder.id], payment_id);

      console.log(
        `[Rewards Store Order Created] #${finalOrderId} (${product_name}) linked to Redemption #${redemptionId} -> Seller #${seller.id}`
      );

      // WhatsApp alert to the product's seller with Pack Order / Cancel Order buttons.
      void notifySellerNewOrder(dbOrder.id);
      void import("../services/notificationTriggers.service").then((m) => m.notifyCcartOrder({ userId: authenticatedUserId, orderId: dbOrder.id, orderNo: finalOrderId, points: orderPoints })).catch(() => {});

      // 5. Calculate Deterministic Settlement Breakdown (Paid by Cikka Corporate Treasury)
      const profile = await getSellerSettlementProfile(seller.id, category);
      // ₹15 + GST seller fee: once per seller (this order holds all of the seller's C-Cart items).
      const breakdown = calculateSettlementBreakdown(orderValue, { ...profile.customConfig, shippingFee: shipQuote.charge }, 1, {
        includeCustomerPlatformFee: sellerIdx === 0,
      });
      const netSellerPayout = breakdown.sellerNetSettlement;
      const netPaise = Math.round(netSellerPayout * 100);

      // 6. Resolve Seller Razorpay Linked Account
      let rzpAccountId = usableLinkedAccountId(seller.razorpayAccountId || (seller.onboarding as any)?.razorpayAccountId);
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
          console.warn(`[Rewards Route Account Notice]: ${accErr.message}`);
        }
      }

      // 7. Seller payout funded from Cikka's OWN Razorpay balance (never from the buyer's Rs11.79 payment).
      // Honest status: ON_HOLD / SETTLED only if a transfer really exists; PENDING_TRANSFER (manual mode / no account)
      // or FAILED (error kept in ledgerBreakdown.payout) are picked up by the retry job.
      const payoutOutcome = await attemptCcartTransfer({
        orderNumber: finalOrderId,
        rzpAccountId,
        netPayable: netSellerPayout,
        notes: {
          redemptionNumber: redemptionId,
          category,
          productValue: String(orderValue),
          pointsBurned: String(orderPoints),
          netPayable: String(netSellerPayout),
        },
      });
      if (payoutOutcome.transferStatus !== "ON_HOLD" && payoutOutcome.transferStatus !== "SETTLED") {
        console.error(`[CCart Payout][ALERT] #${finalOrderId}: seller payout Rs${netSellerPayout} is ${payoutOutcome.transferStatus}${payoutOutcome.error ? " (" + payoutOutcome.error + ")" : ""}`);
      }
      const costLedger = buildCostLedger({
        sellerPayout: netSellerPayout,
        shippingCostEstimate: shipQuote.charge,
        pointsBurned: orderPoints,
        customerFeePaid: sellerIdx === 0 ? customerFeePaid : 0,
        razorpayFee: sellerIdx === 0 ? paymentFeeTax?.fee ?? null : null,
        razorpayTax: sellerIdx === 0 ? paymentFeeTax?.tax ?? null : null,
      });

      // 8. Record Deterministic Settlement in Prisma (100% Cikka Retained Customer Fee Revenue)
      // T+${holdDays} starts at delivery (orderStatusMachine.startDeliveryHold); no release date until then.
      const holdUntil: Date | null = null;

      const settlement = await prisma.settlement.create({
        data: {
          sellerId: seller.id,
          orderId: dbOrder.id,
          orderNumber: finalOrderId,
          periodStart: new Date(),
          periodEnd: new Date(),
          category: "Rewards Store Redemption",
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
          customerTotalPayment: sellerIdx === 0 ? customerFeePaid : 0,
          cikkaFeeRevenue: breakdown.cikkaFeeRevenue,
          cikkaGstCollected: breakdown.cikkaGstCollected,
          totalDeductions: breakdown.totalSellerDeductions,
          netPayable: breakdown.sellerNetSettlement,
          status: "PENDING",
          transferStatus: payoutOutcome.transferStatus,
          razorpayTransferId: payoutOutcome.transferId,
          razorpayPaymentId: payment_id,
          holdUntil,
          payoutDate: holdUntil,
          ledgerBreakdown: {
            ...breakdown,
            orderId: finalOrderId,
            redemptionId,
            customerPaymentId: payment_id,
            fundingSource: "CIKKA_OWN_BALANCE",
            payoutMode: config.ccartPayoutMode,
            payout: { attempts: payoutOutcome.transferStatus === "PENDING_TRANSFER" ? 0 : 1, lastAttemptAt: new Date().toISOString(), lastError: payoutOutcome.error },
            costLedger,
            holdDays: profile.holdDays,
            shippingQuote: { source: shipQuote.source, courier: shipQuote.courierName, weightKg: shipQuote.weightKg },
            pointsBurned: orderPoints,
            customerFeePaid: sellerIdx === 0 ? customerFeePaid : 0,
            platformFeeDirectToCikka: 11.79,
          } as any,
        } as any,
      });

      // 8b. CI Points were already debited atomically in step 1 (idempotent per Razorpay order).

      // 9. Emit Seller In-App Notifications
      await prisma.notification.create({
        data: {
          sellerId: seller.id,
          type: NotificationType.ORDER,
          title: `Rewards Store Order: #${finalOrderId}`,
          body: `Prepaid by Cikka via CI Points Redemption (${redemptionId}). Mode: Standard. Courier: ${carrier_name || "Shipway Partner"}. Please pack order to generate shipping label.`,
          metadata: {
            orderNumber: finalOrderId,
            redemptionNumber: redemptionId,
            courier: carrier_name,
          },
        },
      }).catch(() => {});


      created.push({
        finalOrderId,
        redemptionId,
        netSellerPayout,
        cikkaFee: breakdown.cikkaFeeRevenue,
        transferId: payoutOutcome.transferId,
        settlementId: settlement.id,
        holdUntil,
      });
      sellerIdx++;
    }
    const first = created[0];
    const finalOrderId = first.finalOrderId;
    const redemptionId = first.redemptionId;
    const netSellerPayout = created.reduce((s, x) => s + x.netSellerPayout, 0);
    const holdUntil = first.holdUntil;

    return {
      order_id: finalOrderId,
      redemption_id: redemptionId,
      customer_payment_id: payment_id,
      customer_fee_paid: customerFeePaid,
      points_burned: numPointsBurned,
      product_value: numProductValue,
      cashback_earned: 0,
      points_earned: 0,
      net_seller_payout: netSellerPayout,
      cikka_retained_earnings: created.reduce((s, x) => s + x.cikkaFee, 0),
      transfer_id: first.transferId,
      settlement_id: first.settlementId,
      order_ids: created.map((x) => x.finalOrderId),
      hold_until: holdUntil,
      awb: null,
      courier: carrier_name,
      tracking_url: `/api/shipway/tracking/${finalOrderId}`,
      // Updated server-side wallet balance (undefined if user not authenticated or no points burned)
      wallet: walletDebitResult
        ? {
            balance_after_points: walletDebitResult.balanceAfterPoints,
            balance_after_cash_rupees: walletDebitResult.balanceAfterPaise / 100,
            ledger_entry_id: walletDebitResult.ledgerEntryId,
          }
        : null,
    };
  } catch (fulfilErr: any) {
    const exists = await prisma.order.count({ where: { userId: authenticatedUserId, orderNumber: { startsWith: "ORD-RW-" }, createdAt: { gte: new Date(Date.now() - 10 * 60_000) }, items: { some: { productId: { in: params.lines.map((l) => l.productId) } } } } }).catch(() => 1);
    if (exists === 0) {
      try {
        await walletService.creditPoints(authenticatedUserId, numPointsBurned, WalletTxType.EARN_ADMIN, {
          idempotencyKey: `REDEEM_REWARD_REFUND:${order_id}`,
          description: `Rewards Store redemption failed: ${product_name}. Points restored`,
          pool: "MAIN",
        });
      } catch (refundErr: any) {
        console.error(`[RewardsStore][ALERT] could not restore ${numPointsBurned} pts user=${authenticatedUserId} order=${order_id}: ${refundErr?.message}`);
      }
      // No order was created at all: the platform fee (Cikka's own revenue, never a seller's) goes back to the buyer too,
      // exactly once per Razorpay order.
      if (payment_id) {
        await issueRefundOnce({
          paymentId: payment_id,
          amountPaise: redemptionFeePaise(),
          reversalKey: `CCART_FAIL:${order_id}`,
          reason: "Rewards Store redemption could not be completed",
        }).catch((e: any) => console.error(`[RewardsStore][ALERT] could not refund the platform fee payment=${payment_id} order=${order_id}: ${e?.message}`));
      }
    } else {
      console.error(`[RewardsStore][ALERT] fulfilment failed after order creation, points kept; manual review user=${authenticatedUserId} order=${order_id}: ${fulfilErr?.message}`);
    }
    throw fulfilErr;
  }
}

/**
 * POST /api/rewards/confirm-redemption
 * Step 2: Confirms standard Razorpay payment signature and runs fulfillment.
 */
export const confirmRedemption = asyncHandler(async (req: Request, res: Response) => {
  const {
    razorpay_order_id,
    razorpay_payment_id,
    razorpay_signature,
    product_name,
    product_value,
    points_burned,
    customer_name,
    customer_email,
    customer_phone,
    delivery_address,
    pincode,
    city,
    carrier_name,
    category,
  } = req.body;

  if (!razorpay_order_id || !razorpay_payment_id || !razorpay_signature) {
    res.status(400).json({
      success: false,
      verified: false,
      error: "Missing required fields: razorpay_order_id, razorpay_payment_id, razorpay_signature",
    });
    return;
  }

  // 1. Verify Signature
  const isValid = razorpayService.verifyPaymentSignature(
    razorpay_order_id,
    razorpay_payment_id,
    razorpay_signature
  );

  if (!isValid) {
    res.status(400).json({
      success: false,
      verified: false,
      error: "Invalid customer payment signature for platform fee",
    });
    return;
  }

  try {
    const terms = await resolveConfirmedRedemption(req, razorpay_order_id, razorpay_payment_id);
    void product_value; void points_burned; // client values are not trusted
    const result = await executeRedemptionFulfillment({
      order_id: razorpay_order_id,
      payment_id: razorpay_payment_id,
      lines: terms.lines,
      product_id: terms.productId,
      product_name: terms.name || product_name,
      product_value: terms.value,
      points_burned: terms.points,
      customer_name,
      customer_email,
      customer_phone,
      delivery_address,
      pincode,
      city,
      carrier_name,
      category,
      authenticatedUserId: req.user!.id,
    });

    res.status(200).json({
      success: true,
      verified: true,
      message:
        "Rewards redemption confirmed, exact CI points burned, and order dispatched.",
      ...result,
    });
  } catch (err: any) {
    const msg = err.message || "Failed to confirm redemption";
    res.status(400).json({
      success: false,
      verified: false,
      error: msg,
    });
  }
});

/**
 * POST /api/rewards/pay-with-card
 * Initiates payment for Platform Fee (₹11.79) via Tokenized Saved Credit Card.
 * Dispatches Bank 3DS OTP challenge.
 */
export const payWithCardForRewards = asyncHandler(async (req: Request, res: Response) => {
  // Simulated 3DS flow with fabricated order/payment ids — no real charge. Disabled in
  // production; use initiate-redemption + Razorpay Checkout + confirm-redemption.
  if (config.isProduction) {
    res.status(501).json({
      success: false,
      error: "Card OTP redemption is disabled in production. Use /api/rewards/initiate-redemption.",
    });
    return;
  }
  const {
    card_id,
    token_id,
    product_name = "Cikka Rewards Store Product",
    product_value = 1000,
    points_required = 1000,
    delivery_option,
    customer_name = "Cikka Member",
    customer_phone = "",
  } = req.body;

  const cardIdentifier = card_id || token_id;
  if (!cardIdentifier) {
    res.status(400).json({
      success: false,
      error: "Card ID or Token ID is required for tokenized checkout",
    });
    return;
  }

  void points_required; void product_value; // client values are not trusted

  let cardTerms: RedemptionTerms;
  try {
    cardTerms = await priceRedemption(req.body);
  } catch (e: any) {
    res.status(e?.httpStatus || 400).json({ success: false, ...(e?.code ? { code: e.code } : {}), error: e?.message || "Invalid reward product" });
    return;
  }
  const numPointsRequired = cardTerms.points;

  // Validate CI Points balance against the authenticated user's real wallet
  {
    const userBalance = (await walletService.getBalance(req.user!.id)).mainCiPoints;
    if (userBalance < numPointsRequired) {
      res.status(400).json({
        success: false,
        error: "points doesnt match the require CI points",
        current_ci_points: userBalance,
        required_ci_points: numPointsRequired,
        shortfall: numPointsRequired - userBalance,
      });
      return;
    }
  }

  // Find saved card
  let savedCard = await prisma.userSavedCard.findFirst({
    where: {
      OR: [{ id: cardIdentifier }, { razorpayTokenId: cardIdentifier }],
    },
  });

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
      cardHolderName: customer_name,
      isDefault: true,
      createdAt: new Date(),
      updatedAt: new Date(),
    } as any;
  }

  // Exact Billing: ₹11.79 platform fee
  const totalPayableRupees = 11.79;
  const amountInPaise = Math.round(totalPayableRupees * 100);

  const orderId = `order_rw_${crypto.randomBytes(7).toString("hex")}`;
  const paymentId = `pay_rw_${crypto.randomBytes(7).toString("hex")}`;

  let rawPhone: string;
  try {
    const acct = await prisma.user.findUnique({ where: { id: req.user!.id }, select: { phone: true } });
    rawPhone = requirePhone(acct?.phone, customer_phone);
  } catch (e: any) {
    if (e instanceof PhoneRequiredError) {
      res.status(400).json({ success: false, code: e.code, error: e.message });
      return;
    }
    throw e;
  }
  const phoneLast4 = rawPhone.slice(-4);

  console.log(
    `[Tokenized Card Rewards Flow] Order: ${orderId}, Card: ${savedCard?.bankName} •••• ${savedCard?.last4}, Amount: ₹${totalPayableRupees}`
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
    amount: totalPayableRupees,
    amount_in_paise: amountInPaise,
    platform_fee: 11.79,
    acs_url: `https://api.razorpay.com/v1/payments/${paymentId}/authenticate`,
    message: `3D Secure OTP dispatched by ${
      savedCard?.bankName || "your bank"
    } to mobile ending with ${phoneLast4}`,
  });
});

/**
 * POST /api/rewards/verify-card-otp
 * Verifies the 6-digit Bank 3DS OTP for the Rewards platform fee,
 * burns exact Y CI points, funds seller via Cikka Treasury on T+7 hold,
 * and pushes shipment to Shipway.
 */
export const verifyCardOtpForRewards = asyncHandler(async (req: Request, res: Response) => {
  const {
    order_id,
    payment_id,
    otp,
    product_name,
    product_value,
    points_burned,
    customer_name,
    customer_email,
    customer_phone,
    delivery_address,
    pincode,
    city,
    carrier_name,
    category,
    delivery_option,
  } = req.body;

  if (!order_id || !payment_id) {
    res.status(400).json({
      success: false,
      error: "Missing required fields: order_id and payment_id",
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

  try {
    // Production: requires a real Razorpay payment bound to this user + product.
    const otpTerms = await resolveConfirmedRedemption(req, order_id, payment_id);
    void product_value; void points_burned; // client values are not trusted
    const result = await executeRedemptionFulfillment({
      order_id,
      payment_id,
      lines: otpTerms.lines,
      product_id: otpTerms.productId,
      product_name: otpTerms.name || product_name,
      product_value: otpTerms.value,
      points_burned: otpTerms.points,
      customer_name,
      customer_email,
      customer_phone,
      delivery_address,
      pincode,
      city,
      carrier_name,
      category,
      authenticatedUserId: req.user!.id,
    });

    res.status(200).json({
      success: true,
      verified: true,
      message:
        "Rewards platform fee authorized, exact CI points burned, and order dispatched.",
      ...result,
    });
  } catch (err: any) {
    res.status(400).json({
      success: false,
      verified: false,
      error: err.message || "Failed to verify rewards card OTP",
    });
  }
});
