import crypto from 'crypto';
import { parseHubbleValidTill } from "../utils/voucherExpiry";
import { Request, Response } from 'express';
import { HubbleService } from '../services/hubble.service';
import { HubbleRestClient } from '../services/hubble-rest.service';
import { walletService } from '../services/wallet.service';
import { RewardsCalcService } from '../services/rewardsCalc.service';
import { prisma } from '../config/prisma';
import { WalletTxType } from '../generated/prisma/client';
import { notifyVoucherRedeemed } from '../services/notificationTriggers.service';
import { requirePhone, cleanIndianMobile } from '../utils/buyerPhone';
import { config } from '../config/env';

export const HUBBLE_MAX_QUANTITY = 10;

export type HubbleOrderValidation =
  | { ok: true; denomination: number; quantity: number; totalRupees: number; points: number }
  | { ok: false; error: string };

/**
 * Pure validation of a Hubble order request. The client `amount` is never trusted: the total is
 * denomination * quantity from validated integers and must match `amount` if the client sent one.
 */
export function validateHubbleOrder(
  body: { denomination?: any; quantity?: any; amount?: any },
  brand: {
    denominationType?: string;
    amountRestrictions?: {
      minOrderAmount?: number; maxOrderAmount?: number; minVoucherAmount?: number;
      maxVoucherAmount?: number; maxVouchersPerOrder?: number; denominations?: number[] | null;
    };
  } | null
): HubbleOrderValidation {
  const denomination = Number(body.denomination);
  const quantity = body.quantity === undefined || body.quantity === null || body.quantity === '' ? 1 : Number(body.quantity);
  if (!Number.isInteger(denomination) || denomination <= 0) return { ok: false, error: 'denomination must be a positive whole number' };
  if (!Number.isInteger(quantity) || quantity < 1) return { ok: false, error: 'quantity must be a whole number >= 1' };
  const r = brand?.amountRestrictions;
  const maxQty = Math.min(HUBBLE_MAX_QUANTITY, r?.maxVouchersPerOrder && r.maxVouchersPerOrder > 0 ? r.maxVouchersPerOrder : HUBBLE_MAX_QUANTITY);
  if (quantity > maxQty) return { ok: false, error: `quantity cannot exceed ${maxQty}` };
  if (!brand) return { ok: false, error: 'Unknown product' };
  const list = r?.denominations;
  if (Array.isArray(list) && list.length > 0) {
    if (!list.map(Number).includes(denomination)) return { ok: false, error: `denomination ${denomination} is not offered for this product` };
  } else if (r) {
    if (r.minVoucherAmount && denomination < r.minVoucherAmount) return { ok: false, error: `denomination below minimum ${r.minVoucherAmount}` };
    if (r.maxVoucherAmount && denomination > r.maxVoucherAmount) return { ok: false, error: `denomination above maximum ${r.maxVoucherAmount}` };
  } else {
    return { ok: false, error: 'Product denominations unavailable' };
  }
  const totalRupees = denomination * quantity;
  if (r?.minOrderAmount && totalRupees < r.minOrderAmount) return { ok: false, error: `order total below minimum ${r.minOrderAmount}` };
  if (r?.maxOrderAmount && totalRupees > r.maxOrderAmount) return { ok: false, error: `order total above maximum ${r.maxOrderAmount}` };
  if (body.amount !== undefined && body.amount !== null && body.amount !== '' && Number(body.amount) !== totalRupees) {
    return { ok: false, error: `amount mismatch: expected ${totalRupees}` };
  }
  return { ok: true, denomination, quantity, totalRupees, points: Math.ceil(RewardsCalcService.calculateCouponPointsRequired(totalRupees)) };
}

/** Definite partner rejection (safe to refund). Timeouts / network / unknown errors are NOT definite. */
export function isDefiniteHubbleFailure(err: any): boolean {
  const m = String(err?.message || '');
  if (/Hubble order API error \(4\d\d\)/.test(m)) return true;
  if (/^Hubble order (failed|cancelled|reversed)/i.test(m)) return true;
  return false;
}

/**
 * Resolve a Hubble user identifier to an authoritative database User record.
 * Supports direct UUID/User ID, phone number, or cikka_<phone> format.
 */
async function resolveHubbleUser(identifier?: string | null) {
  if (!identifier) return null;
  const trimmed = String(identifier).trim();

  // 1. Direct match on user.id
  let user = await prisma.user.findUnique({
    where: { id: trimmed },
  });
  if (user) return user;

  // 2. Normalize 10-digit phone
  const cleanPhone = trimmed.replace(/\D/g, '').slice(-10);
  if (cleanPhone.length === 10) {
    user = await prisma.user.findFirst({
      where: {
        OR: [
          { phone: { contains: cleanPhone } },
          { phone: cleanPhone },
          { phone: `+91${cleanPhone}` },
        ],
      },
    });
    if (user) return user;
  }

  return null;
}

/**
 * Helper to verify partner secret for Hubble callbacks
 */
function verifyPartnerSecret(req: Request): boolean {
  // Local development / tests only: no partner secret required. Every other environment
  // (production, staging, preview...) must present the configured secret.
  if (config.isDevelopment || config.isTest) return true;

  const expectedSecret = process.env.HUBBLE_APP_SECRET || process.env.HUBBLE_SECRET;
  const provided = req.headers['x-hubble-secret'];
  if (!expectedSecret || typeof provided !== 'string' || !provided) return false; // fail closed
  // Constant-time compare over fixed-length digests.
  const a = crypto.createHash('sha256').update(provided).digest();
  const b = crypto.createHash('sha256').update(expectedSecret).digest();
  return crypto.timingSafeEqual(a, b);
}

export class HubbleController {
  /**
   * Endpoint: POST /api/hubble/sso-token
   * Generates a Hubble RS256 SSO token and embed URL for the mobile app
   */
  static async getSSOToken(req: Request, res: Response): Promise<void> {
    try {
      const authUserId = (req as any).user?.id;
      let dbUser = authUserId ? await prisma.user.findUnique({ where: { id: authUserId } }) : null;

      // Identity must come from the signed-in user. A caller that is not signed in may only supply an
      // identity in the body if it proves it is the Hubble partner (x-hubble-secret); otherwise anyone
      // could mint an SSO token for someone else's account and spend their CI Points.
      if (!dbUser && !verifyPartnerSecret(req)) {
        res.status(401).json({ success: false, error: 'Authentication required' });
        return;
      }
      const bodyIdentity = dbUser ? {} : (req.body || {});
      const { phone, userId, name, email } = bodyIdentity as any;

      // User session fallback (authenticated user preferred)
      // Real phone only (account, then request); production never invents one.
      const userPhone = requirePhone(dbUser?.phone, phone, (req as any).user?.phone);
      const userIdentifier = dbUser?.id || userId || (req as any).user?.id || `cikka_${userPhone}`;
      const userName = dbUser?.name || name || (req as any).user?.name || 'Cikka User';
      const userEmail = dbUser?.email || email || (req as any).user?.email || `${userPhone}@cikka.app`;

      const ssoData = HubbleService.generateSSOToken({
        phone: userPhone,
        userId: userIdentifier,
        name: userName,
        email: userEmail,
      });

      res.status(200).json({
        success: true,
        message: 'Hubble SSO token verified successfully',
        userId: userIdentifier,
        phoneNumber: userPhone,
        phone: userPhone,
        name: userName,
        email: userEmail,
        token: ssoData.token,
        embedUrl: ssoData.embedUrl,
        data: ssoData,
      });
    } catch (error: any) {
      console.error('[HubbleController] Failed to generate SSO token:', error);
      if (error?.code === 'PHONE_REQUIRED') {
        res.status(400).json({ success: false, code: 'PHONE_REQUIRED', error: error.message });
        return;
      }
      res.status(500).json({
        success: false,
        error: error.message || 'Failed to generate Hubble SSO token',
      });
    }
  }

  /**
   * Endpoint: GET /api/hubble/balance?userId={userId}
   * Hubble calls this to fetch user's CI Points balance from PostgreSQL UserWallet
   */
  static async getBalance(req: Request, res: Response): Promise<void> {
    try {
      if (!verifyPartnerSecret(req)) {
        res.status(401).json({
          status: 'FAILED',
          failureReason: 'Unauthorized Hubble partner request',
        });
        return;
      }

      const userIdParam = (req.query.userId as string) || (req.query.user_id as string) || (req.query.phone as string);
      const user = await resolveHubbleUser(userIdParam);

      if (!user) {
        res.status(200).json({
          status: 'SUCCESS',
          userId: userIdParam || 'unknown',
          totalCoins: 0,
          coins: 0,
          balance: 0,
          total_coins: 0,
          consumptionEligibility: {
            allowed: false,
          },
        });
        return;
      }

      const wallet = await walletService.getBalance(user.id);
      const currentBalance = wallet.mainCiPoints;

      res.status(200).json({
        status: 'SUCCESS',
        userId: user.id,
        totalCoins: currentBalance,
        coins: currentBalance,
        balance: currentBalance,
        total_coins: currentBalance,
        consumptionEligibility: {
          allowed: currentBalance > 0,
        },
      });
    } catch (error: any) {
      console.error('[HubbleController] Failed to fetch balance:', error);
      res.status(200).json({
        status: 'FAILED',
        failureReason: error.message || 'Internal error fetching coin balance',
      });
    }
  }

  /**
   * Endpoint: POST /api/hubble/debit
   * Hubble calls this to debit CI Points when redeeming a gift card
   * Persisted atomically to PostgreSQL UserWallet and LoyaltyLedger with idempotency
   */
  static async debitCoins(req: Request, res: Response): Promise<void> {
    try {
      if (!verifyPartnerSecret(req)) {
        res.status(401).json({
          status: 'FAILED',
          failureReason: 'Unauthorized Hubble partner request',
        });
        return;
      }

      const { userId, coins, referenceId } = req.body || {};

      if (!userId || !referenceId || typeof coins !== 'number') {
        res.status(200).json({
          status: 'FAILED',
          failureReason: 'Missing required parameters: userId, coins, or referenceId',
        });
        return;
      }

      const numCoins = Math.round(Number(coins));
      if (numCoins <= 0) {
        res.status(200).json({
          status: 'FAILED',
          failureReason: 'Invalid coins amount. Must be greater than zero.',
        });
        return;
      }

      const user = await resolveHubbleUser(userId);
      if (!user) {
        res.status(200).json({
          status: 'FAILED',
          failureReason: 'User not found in system',
          balance: 0,
        });
        return;
      }

      // A reference that was already reversed / rolled back can never be debited again (otherwise a
      // replayed debit would answer SUCCESS without taking points, and the voucher would be free).
      const alreadyReversed =
        (await prisma.loyaltyLedger.findUnique({ where: { idempotencyKey: `HUBBLE_REVERSE:${referenceId}` } })) ??
        (await prisma.loyaltyLedger.findUnique({ where: { idempotencyKey: `HUBBLE_ORDER_ROLLBACK:${referenceId}` } }));
      if (alreadyReversed) {
        res.status(200).json({ status: 'FAILED', failureReason: 'This reference was already reversed', referenceId });
        return;
      }
      // A replay of the same reference must be for the same user and amount.
      const priorDebit = await prisma.loyaltyLedger.findUnique({ where: { idempotencyKey: `HUBBLE_DEBIT:${referenceId}` } });
      if (priorDebit && (priorDebit.userId !== user.id || Math.abs(priorDebit.pointsDelta) !== numCoins)) {
        console.error(`[HubbleController][ALERT] debit replay mismatch ref=${referenceId}`);
        res.status(200).json({ status: 'FAILED', failureReason: 'Reference already used for a different request', referenceId });
        return;
      }

      try {
        const result = await walletService.debitPoints(
          user.id,
          numCoins,
          WalletTxType.REDEEM_REWARD,
          {
            description: 'Brand Voucher Redeemed',
            idempotencyKey: `HUBBLE_DEBIT:${referenceId}`,
            redemptionId: referenceId,
            pool: "MAIN",
          }
        );

        console.log(`[HubbleController] Successfully debited ${numCoins} CI Points from ${user.id}. Remaining: ${result.balanceAfterPoints}`);

        res.status(200).json({
          status: 'SUCCESS',
          transactionId: `cikka_txn_${result.ledgerEntryId}`,
          balance: result.balanceAfterPoints,
          totalCoins: result.balanceAfterPoints,
          coins: result.balanceAfterPoints,
          total_coins: result.balanceAfterPoints,
          referenceId,
        });
      } catch (debitErr: any) {
        const currentWallet = await walletService.getBalance(user.id);
        res.status(200).json({
          status: 'FAILED',
          failureReason: debitErr.message || 'Insufficient balance',
          balance: currentWallet.mainCiPoints,
        });
      }
    } catch (error: any) {
      console.error('[HubbleController] Failed to debit coins:', error);
      res.status(200).json({
        status: 'FAILED',
        failureReason: error.message || 'Internal error processing coin debit',
      });
    }
  }

  /**
   * Endpoint: POST /api/hubble/reverse
   * Hubble calls this to refund CI Points if a gift card transaction fails or is cancelled
   */
  static async reverseDebit(req: Request, res: Response): Promise<void> {
    try {
      if (!verifyPartnerSecret(req)) {
        res.status(401).json({
          status: 'FAILED',
          failureReason: 'Unauthorized Hubble partner request',
        });
        return;
      }

      const { userId, referenceId } = req.body || {};

      if (!userId || !referenceId) {
        res.status(200).json({
          status: 'FAILED',
          failureReason: 'Missing required parameters: userId or referenceId',
        });
        return;
      }

      const user = await resolveHubbleUser(userId);
      if (!user) {
        res.status(200).json({
          status: 'FAILED',
          failureReason: 'User not found in system',
        });
        return;
      }

      // 1. Idempotency check: already reversed (partner reverse, or our own order rollback)?
      const reverseKey = `HUBBLE_REVERSE:${referenceId}`;
      const existingReverse =
        (await prisma.loyaltyLedger.findUnique({ where: { idempotencyKey: reverseKey } })) ??
        (await prisma.loyaltyLedger.findUnique({ where: { idempotencyKey: `HUBBLE_ORDER_ROLLBACK:${referenceId}` } }));
      if (existingReverse) {
        console.log(`[HubbleController] Duplicate reverse request for referenceId: ${referenceId}`);
        res.status(200).json({
          status: 'SUCCESS',
          message: 'Already reversed',
          transactionId: `cikka_txn_rev_${existingReverse.id}`,
          balance: existingReverse.balanceAfterPoints,
          referenceId,
        });
        return;
      }

      // 2. Verify original debit exists in PostgreSQL ledger
      const originalDebit =
        (await prisma.loyaltyLedger.findUnique({ where: { idempotencyKey: `HUBBLE_DEBIT:${referenceId}` } })) ??
        (await prisma.loyaltyLedger.findUnique({ where: { idempotencyKey: `HUBBLE_ORDER_DEBIT:${referenceId}` } }));

      if (!originalDebit) {
        res.status(200).json({
          status: 'FAILED',
          failureReason: `Original debit transaction for reference ${referenceId} not found`,
        });
        return;
      }

      // Always credit the user who was actually debited, never the request-body user.
      if (originalDebit.userId !== user.id) {
        console.error(`[HubbleController][ALERT] reverse user mismatch ref=${referenceId} body=${user.id} debited=${originalDebit.userId}`);
        res.status(200).json({ status: 'FAILED', failureReason: 'Reference does not belong to this user' });
        return;
      }
      const coinsToRefund = Math.abs(originalDebit.pointsDelta);

      // 3. Atomically restore CI Points
      const refundResult = await walletService.creditPoints(
        originalDebit.userId,
        coinsToRefund,
        WalletTxType.EARN_ADMIN,
        {
          description: "Voucher Points Restored",
          idempotencyKey: reverseKey,
          redemptionId: referenceId,
          pool: "MAIN",
        }
      );

      await prisma.hubbleOrder.updateMany({ where: { orderReference: referenceId }, data: { status: 'REFUNDED_BY_PARTNER' } }).catch(() => {});
      console.log(`[HubbleController] Successfully reversed debit ${referenceId} for ${originalDebit.userId}. New balance: ${refundResult.balanceAfterPoints}`);

      res.status(200).json({
        status: 'SUCCESS',
        transactionId: `cikka_txn_rev_${refundResult.ledgerEntryId}`,
        balance: refundResult.balanceAfterPoints,
        referenceId,
      });
    } catch (error: any) {
      console.error('[HubbleController] Failed to reverse debit:', error);
      res.status(200).json({
        status: 'FAILED',
        failureReason: error.message || 'Internal error processing coin reversal',
      });
    }
  }

  /**
   * Endpoint: GET /api/hubble/brands
   * Discover available brands, gift cards, and coupons
   */
  static async getBrands(req: Request, res: Response): Promise<void> {
    try {
      const { category, q, pageNo, limit } = req.query;
      const result = await HubbleRestClient.getBrands({
        category: typeof category === 'string' ? category : undefined,
        q: typeof q === 'string' ? q : undefined,
        pageNo: pageNo ? parseInt(String(pageNo), 10) : undefined,
        limit: limit ? parseInt(String(limit), 10) : undefined,
      });

      res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
      res.setHeader('Pragma', 'no-cache');
      res.setHeader('Expires', '0');

      res.status(200).json({
        success: true,
        data: result.data,
        total: result.total,
        source: result.source,
        isLiveApi: result.isLiveApi,
      });
    } catch (error: any) {
      console.error('[HubbleController] Failed to fetch brands:', error);
      res.status(500).json({
        success: false,
        error: error.message || 'Failed to fetch gift card brands',
      });
    }
  }

  /**
   * Endpoint: GET /api/hubble/brands/:id
   * Get complete details for a specific brand
   */
  static async getBrandById(req: Request, res: Response): Promise<void> {
    try {
      const { id } = req.params;
      const brand = await HubbleRestClient.getBrandById(id);

      if (!brand || !brand.data) {
        res.status(404).json({
          success: false,
          error: 'Brand not found',
        });
        return;
      }

      res.status(200).json({
        success: true,
        data: brand.data,
        source: brand.source,
        isLiveApi: brand.isLiveApi,
      });
    } catch (error: any) {
      console.error('[HubbleController] Failed to fetch brand details:', error);
      res.status(500).json({
        success: false,
        error: error.message || 'Failed to fetch brand details',
      });
    }
  }

  /**
   * Endpoint: POST /api/hubble/orders
   * Place an order to generate gift card vouchers.
   * STRICT SECURITY: Requires authenticated user, validates CI Points balance in PostgreSQL,
   * atomically burns points before order placement, and automatically rolls back points if Hubble API fails.
   */
  static async createOrder(req: Request, res: Response): Promise<void> {
    try {
      const authUserId = (req as any).user?.id;
      if (!authUserId) {
        res.status(401).json({
          success: false,
          error: 'Authentication required to redeem vouchers',
        });
        return;
      }

      const { productId, customerDetails, brandTitle } = req.body;
      const cleanBrand =
        typeof brandTitle === "string" && brandTitle.trim() && !/hubble/i.test(brandTitle)
          ? brandTitle.trim()
          : "";

      if (!productId) {
        res.status(400).json({
          success: false,
          error: 'productId is required',
        });
        return;
      }

      let brandForValidation: any = null;
      try {
        brandForValidation = (await HubbleRestClient.getBrandById(String(productId))).data;
      } catch (e: any) {
        res.status(503).json({ success: false, error: 'Unable to verify product right now. Please try again.' });
        return;
      }
      const validation = validateHubbleOrder(req.body, brandForValidation);
      if (!validation.ok) {
        res.status(400).json({ success: false, error: validation.error });
        return;
      }
      const denomNum = validation.denomination;
      const qtyNum = validation.quantity;
      const totalAmount = validation.totalRupees;
      // 6 CI Points = ₹1 coupon valuation, computed server-side only
      const totalPointsRequired = validation.points;

      // 1. Verify User CI Points balance in PostgreSQL UserWallet
      const wallet = await walletService.getBalance(authUserId);
      if (wallet.mainCiPoints < totalPointsRequired) {
        res.status(400).json({
          success: false,
          error: `Insufficient CI Points. Required: ${totalPointsRequired}, Available: ${wallet.mainCiPoints}`,
          required_points: totalPointsRequired,
          current_points: wallet.mainCiPoints,
        });
        return;
      }

      // Real buyer phone must exist BEFORE points are debited (no invented number, flag N8).
      {
        const buyer = await prisma.user.findUnique({ where: { id: authUserId }, select: { phone: true } });
        const effectivePhone = customerDetails ? customerDetails.phoneNumber : (buyer?.phone || (req as any).user?.phone);
        if (config.isProduction && !cleanIndianMobile(effectivePhone)) {
          res.status(400).json({ success: false, code: 'PHONE_REQUIRED', error: 'A verified mobile number is required. Please add your phone number to your profile.' });
          return;
        }
      }

      // 2. Generate unique order reference and atomically debit points BEFORE calling partner
      // Client retries (timeouts, double taps) send the same Idempotency-Key, so they map to the same
      // order reference and can never debit the points twice.
      const idemHeader = String(req.headers['idempotency-key'] || '').trim().slice(0, 128);
      const orderReference = idemHeader
        ? `hubble_ord_${crypto.createHash('sha256').update(`${authUserId}:${idemHeader}`).digest('hex').slice(0, 32)}`
        : `hubble_ord_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
      if (idemHeader) {
        const prior = await prisma.hubbleOrder.findUnique({ where: { orderReference }, select: { status: true } });
        if (prior) {
          res.status(409).json({
            success: false,
            code: 'DUPLICATE_ORDER',
            error: 'This redemption was already submitted. Check My Coupons for your voucher.',
            status: prior.status,
          });
          return;
        }
      }
      let debitResult;
      try {
        debitResult = await walletService.debitPoints(
          authUserId,
          totalPointsRequired,
          WalletTxType.REDEEM_REWARD,
          {
            description: cleanBrand ? `${cleanBrand} Voucher` : "Brand Voucher Redeemed",
            idempotencyKey: `HUBBLE_ORDER_DEBIT:${orderReference}`,
            redemptionId: orderReference,
            pool: "MAIN",
          }
        );
      } catch (debitErr: any) {
        res.status(400).json({
          success: false,
          error: debitErr.message || 'Failed to debit CI Points for gift card order',
        });
        return;
      }
      if (debitResult?.duplicate) {
        // A parallel request with the same Idempotency-Key already took the points and owns this order.
        res.status(409).json({
          success: false,
          code: 'DUPLICATE_ORDER',
          error: 'This redemption was already submitted. Check My Coupons for your voucher.',
        });
        return;
      }

      await prisma.hubbleOrder.create({
        data: { userId: authUserId, orderReference, productId: String(productId), denomination: denomNum, quantity: qtyNum, points: totalPointsRequired, status: 'DEBITED' },
      }).catch((e: any) => console.error('[HubbleController][ALERT] could not record HubbleOrder', orderReference, e?.message));

      // 3. Dispatch order creation to Hubble REST API
      try {
        const user = await prisma.user.findUnique({ where: { id: authUserId } });
        const orderResult = await HubbleRestClient.placeOrder({
          productId,
          referenceId: orderReference,
          amount: totalAmount,
          denominationDetails: [
            {
              denomination: denomNum,
              quantity: qtyNum,
            },
          ],
          customerDetails: customerDetails || {
            name: user?.name || (req as any).user?.name || 'Cikka Member',
            phoneNumber: requirePhone(user?.phone, (req as any).user?.phone),
            email: user?.email || (req as any).user?.email || 'member@cikka.app',
          },
        });

        // 3b. Persist vouchers to PostgreSQL UserVoucher vault
        if (Array.isArray(orderResult.vouchers) && orderResult.vouchers.length > 0) {
          try {
            const { data: brand } = await HubbleRestClient.getBrandById(productId).catch(() => ({ data: null }));
            const brandTitle = brand?.title || req.body.brandTitle || "Brand Voucher";
            const brandCategory = (brand?.category && brand.category[0]) || "GENERAL";
            const brandLogo = brand?.logoUrl || null;

            for (let i = 0; i < orderResult.vouchers.length; i++) {
              const v = orderResult.vouchers[i];
              const vRef = v.id ? `${orderReference}_${v.id}` : `${orderReference}_${i}`;

              // Real expiry comes from the Hubble API response. A locally generated (mock/catalog) voucher has no real expiry, so it is never stamped.
              try {
                const existing = await prisma.userVoucher.findFirst({ where: { userId: authUserId, orderReference: vRef }, select: { id: true } });
                const createdVoucher = existing ?? await prisma.userVoucher.create({
                  data: {
                    userId: authUserId,
                    orderReference: vRef,
                    productId,
                    brandTitle,
                    brandCategory,
                    brandLogo,
                    cardNumber: v.cardNumber || `VCHR-${Date.now()}-${Math.floor(1000 + Math.random() * 9000)}`,
                    cardPin: v.cardPin || null,
                    denomination: Number(v.amount) || denomNum,
                    pointsBurned: RewardsCalcService.calculateCouponPointsRequired(Number(v.amount) || denomNum),
                    validTill: orderResult.source === 'hubble_api' ? parseHubbleValidTill(v.validTill) : null,
                    cardType: v.cardType || brand?.cardType || "CARD_AND_PIN_NO_SECURED",
                    status: "ACTIVE",
                  },
                });
                if (!existing) {
                  await notifyVoucherRedeemed({ userId: authUserId, voucherId: createdVoucher.id, value: Number(v.amount) || denomNum, brand: brandTitle })
                    .catch((e: any) => console.warn('[HubbleController] voucher notification failed:', e?.message));
                }
              } catch (oneErr: any) {
                // The user was already charged; never lose the card silently.
                console.error(`[HubbleController][ALERT] voucher NOT saved to My Coupons ref=${vRef} user=${authUserId} brand=${brandTitle} cardNumber=${v.cardNumber ? '***' + String(v.cardNumber).slice(-4) : 'n/a'}: ${oneErr?.message}`);
              }
            }
          } catch (persistErr: any) {
            console.warn("[HubbleController] Failed to persist vouchers to UserVoucher:", persistErr.message);
          }
        }

        await prisma.hubbleOrder.updateMany({ where: { orderReference }, data: { status: 'PLACED' } }).catch(() => {});
        res.status(201).json({
          success: true,
          message: 'Gift card vouchers created successfully',
          data: orderResult,
          points_burned: totalPointsRequired,
          remaining_points: debitResult.balanceAfterPoints,
          cashback_earned: 0, // Strict rule: No cashback on coupon/voucher redemption
          points_earned: 0,   // Strict rule: No rewards or CI points earned on coupon redemption
          source: orderResult.source,
          isLiveApi: orderResult.isLiveApi,
        });
      } catch (hubbleError: any) {
        if (!isDefiniteHubbleFailure(hubbleError)) {
          // Timeout / network / unknown: the partner may have issued the voucher. Never auto-refund.
          console.error(`[HubbleController][ALERT] order outcome UNKNOWN, PENDING_RECONCILE ref=${orderReference} user=${authUserId} points=${totalPointsRequired}: ${hubbleError?.message}`);
          await prisma.hubbleOrder.updateMany({ where: { orderReference }, data: { status: 'PENDING_RECONCILE', failureReason: String(hubbleError?.message || '').slice(0, 500) } }).catch(() => {});
          res.status(202).json({
            success: false,
            pending: true,
            status: 'PENDING_RECONCILE',
            order_reference: orderReference,
            error: 'Your order is being confirmed with the partner. Points are held and will be refunded automatically if it fails.',
          });
          return;
        }
        console.error('[HubbleController] Order definitively rejected, rolling back debited CI points:', hubbleError);
        try {
          await walletService.creditPoints(
            authUserId,
            totalPointsRequired,
            WalletTxType.EARN_ADMIN,
            {
              description: "Voucher Points Restored",
              idempotencyKey: `HUBBLE_ORDER_ROLLBACK:${orderReference}`,
              redemptionId: orderReference,
              pool: "MAIN",
            }
          );
          await prisma.hubbleOrder.updateMany({ where: { orderReference }, data: { status: 'FAILED_REFUNDED', failureReason: String(hubbleError?.message || '').slice(0, 500) } }).catch(() => {});
        } catch (rollbackErr: any) {
          console.error(`[HubbleController][ALERT] Failed to rollback points after definite order failure ref=${orderReference}:`, rollbackErr);
          await prisma.hubbleOrder.updateMany({ where: { orderReference }, data: { status: 'PENDING_RECONCILE', failureReason: 'rollback failed' } }).catch(() => {});
        }

        res.status(502).json({
          success: false,
          error: hubbleError.message || 'Failed to place gift card order with partner. Points have been refunded.',
        });
      }
    } catch (error: any) {
      console.error('[HubbleController] Failed to create order:', error);
      res.status(500).json({
        success: false,
        error: error.message || 'Failed to create gift card vouchers',
      });
    }
  }

  /**
   * Endpoint: GET /api/hubble/wallet
   * Get partner wallet balance
   */
  static async getWallet(req: Request, res: Response): Promise<void> {
    try {
      const wallet = await HubbleRestClient.getWallet();
      res.status(200).json({
        success: true,
        data: wallet,
      });
    } catch (error: any) {
      res.status(500).json({
        success: false,
        error: error.message || 'Failed to fetch wallet balance',
      });
    }
  }

  /**
   * Endpoint: GET /api/hubble/status
   * Get integration status
   */
  static async getStatus(req: Request, res: Response): Promise<void> {
    try {
      const hasAppSecret = !!process.env.HUBBLE_APP_SECRET;
      const hasRestClientSecret = !!process.env.HUBBLE_REST_CLIENT_SECRET;
      const mockMode = process.env.HUBBLE_MOCK_MODE === 'true';
      const publicIp = await HubbleRestClient.getPublicIp();

      res.status(200).json({
        success: true,
        status: {
          mockMode,
          sdkConfigured: hasAppSecret,
          restApiConfigured: hasRestClientSecret,
          currentPublicIp: publicIp,
          liveApiConnected: !!HubbleRestClient.cachedToken,
          environment: process.env.HUBBLE_ENV || 'staging',
          targetEndpoint: process.env.HUBBLE_ENV === 'production' ? 'https://api.myhubble.money' : 'https://api.dev.myhubble.money',
          lastAuthError: HubbleRestClient.lastAuthError || null,
        },
      });
    } catch (err: any) {
      res.status(500).json({ success: false, error: err.message });
    }
  }

  /**
   * Endpoint: GET /api/hubble/logos/:name
   * Serve crisp company brand logos for Reward Store display
   */
  static getBrandLogo(req: Request, res: Response): void {
    const rawName = (req.params.name || '').toLowerCase().replace(/\.(svg|png|webp|jpg)$/, '');

    const svgMap: Record<string, string> = {
      makemytrip: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 240 70" width="240" height="70">
        <style>
          .t1 { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; font-size: 30px; font-weight: 800; fill: #FFFFFF; }
          .t2 { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; font-size: 30px; font-weight: 900; fill: #EF4444; }
          .sub { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; font-size: 10px; font-weight: 800; fill: #94A3B8; letter-spacing: 3.5px; }
        </style>
        <text x="120" y="38" text-anchor="middle">
          <tspan class="t1">make</tspan><tspan class="t2">my</tspan><tspan class="t1">trip</tspan>
        </text>
        <text x="120" y="55" text-anchor="middle" class="sub">FLIGHTS &amp; HOTELS</text>
      </svg>`,
      playstation: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 220 70" width="220" height="70">
        <g fill="#0070D1" transform="translate(95, 6) scale(1.1)">
          <path d="M15 2C13.3 2 12 3.3 12 5v19.8l5-2.2V6.2c0-.7.5-1.2 1.2-1.2h2.6c.7 0 1.2.5 1.2 1.2v7.6l5-2.2V5c0-1.7-1.3-3-3-3h-9z" fill="#00439C"/>
          <path d="M4 27.6c-2.4 1-3.9 2.5-3.9 4.1 0 2.8 4.2 4.3 10.9 4.3 4.8 0 9.8-.8 13.9-2.2l-2.4-2.8c-3.5 1-7.5 1.6-11.5 1.6-4.5 0-6.9-.9-6.9-1.9 0-.8 1.4-1.7 4-2.3l-4.2-.8zm24.2-3.1l-4.4 2c4.1.9 6.2 2 6.2 3.2 0 1.1-2.2 2-6.2 2.6l1.8 3c6-.9 9.4-2.6 9.4-5.6 0-2.4-2.4-4.2-6.8-5.2z" fill="#0070D1"/>
        </g>
        <text x="110" y="58" text-anchor="middle" font-family="-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif" font-size="12" font-weight="800" fill="#93C5FD" letter-spacing="3.5">PLAYSTATION</text>
      </svg>`,
      apple: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 70" width="200" height="70">
        <g transform="translate(86, 6) scale(1.15)">
          <path d="M15.2 12.9c-.1-2.9 2.4-4.3 2.5-4.4-1.4-2-3.5-2.3-4.2-2.3-1.8-.2-3.5 1.1-4.4 1.1-.9 0-2.3-1-3.8-1-2 0-3.8 1.1-4.8 2.9-2.1 3.6-.5 8.9 1.5 11.8 1 1.4 2.2 3 3.8 2.9 1.5-.1 2.1-1 3.9-1s2.4 1 3.9 1c1.6 0 2.6-1.5 3.6-2.9 1.2-1.7 1.6-3.3 1.7-3.4-.1 0-3.2-1.2-3.3-4.7zM12.4 4.3c.8-1 1.4-2.4 1.2-3.8-1.2.1-2.6.8-3.4 1.8-.7.8-1.3 2.2-1.2 3.6 1.4.1 2.6-.7 3.4-1.6z" fill="#FFFFFF"/>
        </g>
        <text x="100" y="58" text-anchor="middle" font-family="-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif" font-size="12" font-weight="800" fill="#FFFFFF" letter-spacing="3.5">APPLE GIFT</text>
      </svg>`,
      swiggy: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 220 70" width="220" height="70">
        <g transform="translate(36, 14)">
          <rect width="36" height="42" rx="10" fill="#FC8019"/>
          <path d="M18 10c-5.5 0-10 4.5-10 10 0 7.5 10 16 10 16s10-8.5 10-16c0-5.5-4.5-10-10-10zm0 13c-1.7 0-3-1.3-3-3s1.3-3 3-3 3 1.3 3 3-1.3 3-3 3z" fill="#FFFFFF"/>
        </g>
        <text x="135" y="44" font-family="-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif" font-size="28" font-weight="900" fill="#FC8019" letter-spacing="2">SWIGGY</text>
      </svg>`,
      myntra: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 70" width="200" height="70">
        <g transform="translate(85, 4)">
          <path d="M2 30C2 16 10 6 18 18c4 6 7 12 11 12s7-6 11-12c8-12 16-2 16 12 0 10-4 16-8 16s-6-4-10-10c-4-6-6-8-9-8s-5 2-9 8c-4 6-6 10-10 10s-8-6-8-16z" fill="#FF3F6C"/>
        </g>
        <text x="100" y="60" text-anchor="middle" font-family="-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif" font-size="13" font-weight="900" fill="#FFFFFF" letter-spacing="4">MYNTRA</text>
      </svg>`,
      starbucks: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 220 70" width="220" height="70">
        <circle cx="110" cy="24" r="18" fill="#006241"/>
        <circle cx="110" cy="24" r="15" fill="#006241" stroke="#FFFFFF" stroke-width="1.5"/>
        <path d="M104 22c0-2 2-4 6-4s6 2 6 4c0 3-3 6-6 9-3-3-6-6-6-9z" fill="#FFFFFF"/>
        <circle cx="110" cy="18" r="2" fill="#006241"/>
        <text x="110" y="58" text-anchor="middle" font-family="-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif" font-size="12" font-weight="900" fill="#10B981" letter-spacing="4">STARBUCKS</text>
      </svg>`,
      amazon: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 70" width="200" height="70">
        <text x="100" y="38" text-anchor="middle" font-family="-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif" font-size="28" font-weight="900" fill="#FFFFFF" letter-spacing="1">amazon</text>
        <path d="M68 46c20 8 45 8 64 0" stroke="#FF9900" stroke-width="3.5" stroke-linecap="round" fill="none"/>
        <polygon points="132,44 135,49 129,48" fill="#FF9900"/>
      </svg>`,
      zomato: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 70" width="200" height="70">
        <text x="100" y="44" text-anchor="middle" font-family="-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif" font-style="italic" font-size="34" font-weight="900" fill="#E23744" letter-spacing="-1">zomato</text>
      </svg>`,
      uber: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 70" width="200" height="70">
        <text x="100" y="44" text-anchor="middle" font-family="-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif" font-size="32" font-weight="800" fill="#FFFFFF" letter-spacing="1">Uber</text>
      </svg>`,
      flipkart: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 220 70" width="220" height="70">
        <g transform="translate(35, 14)">
          <rect width="36" height="40" rx="8" fill="#2874F0"/>
          <path d="M12 12h12v4H16v6h6v4H16v8h-4V12z" fill="#FFEB3B"/>
        </g>
        <text x="135" y="42" font-family="-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif" font-style="italic" font-size="26" font-weight="900" fill="#FFFFFF">Flipkart</text>
      </svg>`,
      zepto: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 220 70" width="220" height="70">
        <rect width="220" height="70" rx="12" fill="#5A1E96"/>
        <text x="110" y="44" text-anchor="middle" font-family="-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif" font-size="30" font-weight="900" fill="#FF3269" letter-spacing="1">zepto</text>
      </svg>`,
      blinkit: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 220 70" width="220" height="70">
        <rect width="220" height="70" rx="12" fill="#F8CB46"/>
        <text x="110" y="44" text-anchor="middle" font-family="-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif" font-size="28" font-weight="900" fill="#0C831F" letter-spacing="-0.5">blink<tspan fill="#1C1C1C">it</tspan></text>
      </svg>`,
      bigbasket: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 220 70" width="220" height="70">
        <rect width="220" height="70" rx="12" fill="#E21837"/>
        <text x="110" y="38" text-anchor="middle" font-family="-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif" font-size="24" font-weight="900" fill="#FFFFFF">bigbasket</text>
        <text x="110" y="52" text-anchor="middle" font-family="-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif" font-size="10" font-weight="700" fill="#84C225" letter-spacing="2">A TATA ENTERPRISE</text>
      </svg>`,
      reliancesmart: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 220 70" width="220" height="70">
        <rect width="220" height="70" rx="12" fill="#E31837"/>
        <text x="110" y="34" text-anchor="middle" font-family="-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif" font-size="14" font-weight="800" fill="#FFFFFF">RELIANCE</text>
        <text x="110" y="52" text-anchor="middle" font-family="-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif" font-size="20" font-weight="900" fill="#FFEB3B" letter-spacing="1">SMART</text>
      </svg>`,
      jiomart: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 220 70" width="220" height="70">
        <rect width="220" height="70" rx="12" fill="#0F3B82"/>
        <text x="110" y="44" text-anchor="middle" font-family="-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif" font-size="26" font-weight="900" fill="#FFFFFF">Jio<tspan fill="#00A859">Mart</tspan></text>
      </svg>`,
      ikea: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 220 70" width="220" height="70">
        <rect width="220" height="70" rx="12" fill="#0058A3"/>
        <ellipse cx="110" cy="35" rx="80" ry="24" fill="#FFDB00"/>
        <text x="110" y="44" text-anchor="middle" font-family="-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif" font-size="28" font-weight="900" fill="#0058A3" letter-spacing="3">IKEA</text>
      </svg>`,
      croma: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 220 70" width="220" height="70">
        <rect width="220" height="70" rx="12" fill="#121212"/>
        <text x="110" y="44" text-anchor="middle" font-family="-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif" font-size="28" font-weight="900" fill="#00E5BE" letter-spacing="2">croma</text>
      </svg>`,
      reliancedigital: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 220 70" width="220" height="70">
        <rect width="220" height="70" rx="12" fill="#E31837"/>
        <text x="110" y="34" text-anchor="middle" font-family="-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif" font-size="13" font-weight="800" fill="#FFFFFF">RELIANCE</text>
        <text x="110" y="52" text-anchor="middle" font-family="-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif" font-size="18" font-weight="900" fill="#00B0FF" letter-spacing="1">DIGITAL</text>
      </svg>`,
      easemytrip: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 220 70" width="220" height="70">
        <rect width="220" height="70" rx="12" fill="#1A2B49"/>
        <text x="110" y="42" text-anchor="middle" font-family="-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif" font-size="22" font-weight="900" fill="#2D9CDB">Ease<tspan fill="#FFFFFF">My</tspan><tspan fill="#F2994A">Trip</tspan></text>
      </svg>`,
      dominos: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 220 70" width="220" height="70">
        <rect width="220" height="70" rx="12" fill="#0078AE"/>
        <text x="110" y="44" text-anchor="middle" font-family="-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif" font-size="24" font-weight="900" fill="#FFFFFF">Domino's</text>
      </svg>`,
      kfc: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 220 70" width="220" height="70">
        <rect width="220" height="70" rx="12" fill="#A3080C"/>
        <text x="110" y="46" text-anchor="middle" font-family="-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif" font-size="32" font-weight="900" fill="#FFFFFF" letter-spacing="4">KFC</text>
      </svg>`,
      nykaa: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 220 70" width="220" height="70">
        <rect width="220" height="70" rx="12" fill="#FC2779"/>
        <text x="110" y="44" text-anchor="middle" font-family="-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif" font-size="28" font-weight="900" fill="#FFFFFF" letter-spacing="2">NYKAA</text>
      </svg>`,
      ajio: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 220 70" width="220" height="70">
        <rect width="220" height="70" rx="12" fill="#2C4152"/>
        <text x="110" y="46" text-anchor="middle" font-family="-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif" font-size="30" font-weight="900" fill="#FFFFFF" letter-spacing="4">AJIO</text>
      </svg>`,
      kalyan: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 220 70" width="220" height="70">
        <rect width="220" height="70" rx="12" fill="#4B0F1E"/>
        <text x="110" y="38" text-anchor="middle" font-family="-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif" font-size="18" font-weight="900" fill="#F8D38D" letter-spacing="2">KALYAN</text>
        <text x="110" y="52" text-anchor="middle" font-family="-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif" font-size="9" font-weight="700" fill="#FFFFFF" letter-spacing="3">JEWELLERS</text>
      </svg>`,
      steam: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 220 70" width="220" height="70">
        <rect width="220" height="70" rx="12" fill="#171A21"/>
        <text x="110" y="44" text-anchor="middle" font-family="-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif" font-size="28" font-weight="900" fill="#C7D5E0" letter-spacing="3">STEAM</text>
      </svg>`,
      mcdonalds: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 220 70" width="220" height="70">
        <rect width="220" height="70" rx="12" fill="#DA291C"/>
        <text x="110" y="48" text-anchor="middle" font-family="-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif" font-size="38" font-weight="900" fill="#FFC72C" letter-spacing="1">M</text>
      </svg>`,
      pizzahut: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 220 70" width="220" height="70">
        <rect width="220" height="70" rx="12" fill="#EE3124"/>
        <text x="110" y="44" text-anchor="middle" font-family="-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif" font-size="24" font-weight="900" fill="#FFFFFF">Pizza Hut</text>
      </svg>`,
      subway: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 220 70" width="220" height="70">
        <rect width="220" height="70" rx="12" fill="#005C2B"/>
        <text x="110" y="45" text-anchor="middle" font-family="-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif" font-style="italic" font-size="28" font-weight="900" fill="#FFC220">SUB<tspan fill="#FFFFFF">WAY</tspan></text>
      </svg>`,
      baskinrobbins: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 220 70" width="220" height="70">
        <rect width="220" height="70" rx="12" fill="#001F5B"/>
        <text x="110" y="44" text-anchor="middle" font-family="-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif" font-size="24" font-weight="900" fill="#FF69B4">BR <tspan fill="#FFFFFF">31</tspan></text>
      </svg>`,
      barbequenation: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 220 70" width="220" height="70">
        <rect width="220" height="70" rx="12" fill="#D32F2F"/>
        <text x="110" y="38" text-anchor="middle" font-family="-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif" font-size="16" font-weight="900" fill="#FFFFFF">BARBEQUE</text>
        <text x="110" y="52" text-anchor="middle" font-family="-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif" font-size="12" font-weight="800" fill="#FFE082" letter-spacing="3">NATION</text>
      </svg>`,
      naturesbasket: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 220 70" width="220" height="70">
        <rect width="220" height="70" rx="12" fill="#2E7D32"/>
        <text x="110" y="38" text-anchor="middle" font-family="-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif" font-size="17" font-weight="900" fill="#FFFFFF">NATURE'S</text>
        <text x="110" y="52" text-anchor="middle" font-family="-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif" font-size="13" font-weight="800" fill="#C8E6C9" letter-spacing="2">BASKET</text>
      </svg>`,
      spencers: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 220 70" width="220" height="70">
        <rect width="220" height="70" rx="12" fill="#FF6F00"/>
        <text x="110" y="44" text-anchor="middle" font-family="-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif" font-size="24" font-weight="900" fill="#FFFFFF">spencer's</text>
      </svg>`,
      nike: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 220 70" width="220" height="70">
        <rect width="220" height="70" rx="12" fill="#111111"/>
        <text x="110" y="46" text-anchor="middle" font-family="-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif" font-style="italic" font-size="32" font-weight="900" fill="#FFFFFF" letter-spacing="2">NIKE</text>
      </svg>`,
      westside: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 220 70" width="220" height="70">
        <rect width="220" height="70" rx="12" fill="#1A1A1A"/>
        <text x="110" y="44" text-anchor="middle" font-family="-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif" font-size="22" font-weight="800" fill="#E0A96D" letter-spacing="3">WESTSIDE</text>
      </svg>`,
      lifestyle: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 220 70" width="220" height="70">
        <rect width="220" height="70" rx="12" fill="#3E2723"/>
        <text x="110" y="44" text-anchor="middle" font-family="-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif" font-size="22" font-weight="900" fill="#FFD54F" letter-spacing="2">lifestyle</text>
      </svg>`,
      tanishq: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 220 70" width="220" height="70">
        <rect width="220" height="70" rx="12" fill="#3E1716"/>
        <text x="110" y="38" text-anchor="middle" font-family="-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif" font-size="22" font-weight="900" fill="#F4C430" letter-spacing="3">TANISHQ</text>
        <text x="110" y="52" text-anchor="middle" font-family="-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif" font-size="9" font-weight="700" fill="#FFFFFF" letter-spacing="2">A TATA PRODUCT</text>
      </svg>`,
      titan: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 220 70" width="220" height="70">
        <rect width="220" height="70" rx="12" fill="#0A0A0A"/>
        <text x="110" y="44" text-anchor="middle" font-family="-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif" font-size="26" font-weight="900" fill="#D4AF37" letter-spacing="4">TITAN</text>
      </svg>`,
      vijaysales: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 220 70" width="220" height="70">
        <rect width="220" height="70" rx="12" fill="#C62828"/>
        <text x="110" y="44" text-anchor="middle" font-family="-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif" font-size="22" font-weight="900" fill="#FFFFFF" letter-spacing="1">VIJAY SALES</text>
      </svg>`,
      bookmyshow: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 220 70" width="220" height="70">
        <rect width="220" height="70" rx="12" fill="#DC3558"/>
        <text x="110" y="38" text-anchor="middle" font-family="-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif" font-size="18" font-weight="900" fill="#FFFFFF">book<tspan fill="#333333">my</tspan>show</text>
        <text x="110" y="52" text-anchor="middle" font-family="-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif" font-size="10" font-weight="700" fill="#FFFFFF" letter-spacing="2">MOVIES &amp; EVENTS</text>
      </svg>`,
      pvr: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 220 70" width="220" height="70">
        <rect width="220" height="70" rx="12" fill="#F4B400"/>
        <text x="110" y="44" text-anchor="middle" font-family="-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif" font-size="28" font-weight="900" fill="#111111" letter-spacing="3">PVR <tspan font-size="20" fill="#DC2626">INOX</tspan></text>
      </svg>`,
      googleplay: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 220 70" width="220" height="70">
        <rect width="220" height="70" rx="12" fill="#202124"/>
        <text x="110" y="44" text-anchor="middle" font-family="-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif" font-size="20" font-weight="800" fill="#34A853">Google <tspan fill="#FFFFFF">Play</tspan></text>
      </svg>`,
      yatra: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 220 70" width="220" height="70">
        <rect width="220" height="70" rx="12" fill="#EA2330"/>
        <text x="110" y="44" text-anchor="middle" font-family="-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif" font-size="26" font-weight="900" fill="#FFFFFF" letter-spacing="2">yatra</text>
      </svg>`,
      taj: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 220 70" width="220" height="70">
        <rect width="220" height="70" rx="12" fill="#2B2118"/>
        <text x="110" y="38" text-anchor="middle" font-family="-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif" font-size="24" font-weight="900" fill="#D4AF37" letter-spacing="4">TAJ</text>
        <text x="110" y="52" text-anchor="middle" font-family="-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif" font-size="9" font-weight="700" fill="#FFFFFF" letter-spacing="3">HOTELS &amp; RESORTS</text>
      </svg>`,
    };

    const matchedKey = Object.keys(svgMap).find(k => rawName.includes(k));
    const svg = (matchedKey && svgMap[matchedKey]) || `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 70" width="200" height="70">
      <rect width="200" height="70" rx="12" fill="#1E1B2E"/>
      <text x="100" y="42" text-anchor="middle" font-family="-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif" font-size="16" font-weight="700" fill="#A78BFA">${rawName.toUpperCase()}</text>
    </svg>`;

    res.setHeader('Content-Type', 'image/svg+xml');
    res.setHeader('Cache-Control', 'public, max-age=86400');
    res.send(svg);
  }
}
