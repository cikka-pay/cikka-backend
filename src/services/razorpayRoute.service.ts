import axios from "axios";
import crypto from "crypto";
import { config } from "../config/env";
import { prisma } from "../config/prisma";
import { inferIndianStateFromPincode } from "./shipway.service";

export interface CreateLinkedAccountDTO {
  sellerId: string;
  businessName: string;
  businessType?: string;
  email: string;
  phone: string;
  signatoryName?: string;
  panNumber?: string;
  gstNumber?: string;
  bankAccountNumber?: string;
  bankIfsc?: string;
  bankAccountHolder?: string;
  address?: {
    line1?: string;
    city?: string;
    state?: string;
    pincode?: string;
  };
}

export interface LinkedAccountResult {
  success: boolean;
  accountId?: string;
  status?: string;
  message?: string;
  error?: string;
  rawResponse?: any;
}

export interface RouteTransferParams {
  paymentId: string;
  sellerAccountId: string;
  amountInPaise: number;
  holdDays?: number; // Default 7 for strict T+7
  /** Hold with NO release date; the T+7 clock starts at delivery (orderStatusMachine.startDeliveryHold). */
  holdUntilDelivered?: boolean;
  notes?: Record<string, string>;
}

export interface RouteTransferResult {
  success: boolean;
  transferId?: string;
  amount?: number;
  currency?: string;
  onHold?: boolean;
  holdUntil?: Date;
  status?: string;
  message?: string;
  error?: string;
  rawResponse?: any;
}

export interface DirectTransferParams {
  sellerAccountId: string;
  amountInPaise: number;
  /** Idempotency key stored in transfer notes (e.g. "ccart:ORD-RW-123456"). */
  referenceKey: string;
  /** Hold until this date (ignored when already elapsed: the transfer is then not held). */
  holdUntil?: Date | null;
  /** Hold with no release date; released later via updateTransferHoldUntil on delivery. */
  holdUntilDelivered?: boolean;
  notes?: Record<string, string>;
}

export interface ReversalResult {
  success: boolean;
  reversalId?: string;
  transferId?: string;
  amount?: number;
  message?: string;
  error?: string;
}

function getRazorpayAuthHeaders() {
  const keyId = (process.env.RAZORPAY_KEY_ID || config.razorpayKeyId || "").trim();
  const keySecret = (process.env.RAZORPAY_KEY_SECRET || config.razorpayKeySecret || "").trim();

  if (!keyId || !keySecret) {
    throw new Error("Razorpay credentials (RAZORPAY_KEY_ID and RAZORPAY_KEY_SECRET) are not configured.");
  }

  const base64Auth = Buffer.from(`${keyId}:${keySecret}`).toString("base64");

  return {
    Authorization: `Basic ${base64Auth}`,
    "Content-Type": "application/json",
  };
}

const RAZORPAY_BASE_URL = "https://api.razorpay.com/v1";

/**
 * A seller's Route linked-account id, or undefined when it cannot be used. Sandbox runs assign fake
 * "acc_test_*" ids; with a live Razorpay key those do not exist, so a transfer to one can only fail.
 * Treating them as "no account" lets the normal create-a-real-linked-account path run instead.
 */
export function usableLinkedAccountId(id?: string | null): string | undefined {
  const v = (id || "").trim();
  if (!v) return undefined;
  const live = (process.env.RAZORPAY_KEY_ID || "").trim().startsWith("rzp_live");
  if (live && v.startsWith("acc_test_")) {
    console.warn(`[Razorpay Route] ignoring sandbox linked account ${v} under live keys; the seller needs a real linked account`);
    return undefined;
  }
  return v;
}

export const razorpayRouteService = {
  /**
   * 1. Create or link a sub-merchant Linked Account on Razorpay Route
   * Endpoint: POST /v1/accounts
   */
  async createLinkedAccount(data: CreateLinkedAccountDTO): Promise<LinkedAccountResult> {
    const headers = getRazorpayAuthHeaders();

    // Map business type to Razorpay accepted enum values
    let rzpBusinessType = "proprietorship";
    if (data.businessType) {
      const bt = data.businessType.toLowerCase();
      if (bt.includes("pvt") || bt.includes("private")) rzpBusinessType = "private_limited";
      else if (bt.includes("llp")) rzpBusinessType = "llp";
      else if (bt.includes("partnership")) rzpBusinessType = "partnership";
      else if (bt.includes("individual")) rzpBusinessType = "individual";
    }

    const cleanEmail = (data.email || "").trim().toLowerCase();
    if (!cleanEmail) {
      return {
        success: false,
        error: "Seller email is required to create Razorpay Route linked account.",
      };
    }

    const payload: any = {
      email: cleanEmail,
      phone: data.phone.replace(/\D/g, "").slice(-10),
      type: "route",
      legal_business_name: data.businessName || "Cikka Merchant Partner",
      business_type: rzpBusinessType,
      contact_name: data.signatoryName || data.businessName || "Authorized Signatory",
      profile: {
        category: "ecommerce",
        subcategory: "ecommerce_marketplace",
        addresses: {
          registered: {
            street1: data.address?.line1 || "Shop 12",
            street2: "Main Market Road",
            city: data.address?.city || "",
            state: (data.address?.state || inferIndianStateFromPincode(data.address?.pincode, data.address?.city)).toUpperCase(),
            postal_code: data.address?.pincode || "400001",
            country: "IN",
          },
        },
      },
    };

    if (data.panNumber) {
      payload.legal_info = { pan: data.panNumber.toUpperCase() };
      if (data.gstNumber) {
        payload.legal_info.gst = data.gstNumber.toUpperCase();
      }
    }

    try {
      console.log(`[Razorpay Route] Creating linked account for seller ${data.sellerId} (${data.businessName})`);
      const response = await axios.post(`https://api.razorpay.com/v2/accounts`, payload, {
        headers,
        timeout: 15000,
      });

      const accountId = response.data?.id;
      const status = response.data?.status || "ACTIVATED";

      // Update seller records in DB
      await prisma.seller.update({
        where: { id: data.sellerId },
        data: {
          razorpayAccountId: accountId,
          razorpayAccountStatus: status,
        } as any,
      });

      if (data.sellerId) {
        await prisma.sellerOnboarding.updateMany({
          where: { sellerId: data.sellerId },
          data: {
            razorpayAccountId: accountId,
            razorpayAccountStatus: status,
          } as any,
        });
      }

      return {
        success: true,
        accountId,
        status,
        message: "Razorpay Route Linked Account created successfully.",
        rawResponse: response.data,
      };
    } catch (err: any) {
      const errData = err.response?.data;
      const errorMsg = errData?.error?.description || err.message || "Failed to create Razorpay Route linked account";
      console.warn(`[Razorpay Route Warning] Account creation API notice: ${errorMsg}`);

      // Do not hijack/link another seller's Razorpay account by regex-parsing error messages.
      // Return failure so the onboarding/payout team or seller resolves the conflict explicitly.
      return {
        success: false,
        status: "FAILED",
        message: errorMsg,
        rawResponse: errData,
      };

      // 2. Check if Real/Live Mode is active
      const keyId = (process.env.RAZORPAY_KEY_ID || config.razorpayKeyId || "").trim();
      const isLiveKey = keyId.startsWith("rzp_live");
      const isRealMode = isLiveKey || process.env.EXTERNAL_SERVICES_MODE === "real";

      // Only generate mock accounts if strictly in test/stub mode with test keys
      if (!isRealMode && keyId.startsWith("rzp_test")) {
        const mockAccountId = `acc_test_${Date.now().toString(36)}_${Math.random().toString(36).substring(2, 6)}`;
        console.log(`[Razorpay Route - Sandbox Mode] Assigned Linked Account ID: ${mockAccountId} for testing.`);

        try {
          await prisma.seller.update({
            where: { id: data.sellerId },
            data: {
              razorpayAccountId: mockAccountId,
              razorpayAccountStatus: "ACTIVATED",
            } as any,
          });

          await prisma.sellerOnboarding.updateMany({
            where: { sellerId: data.sellerId },
            data: {
              razorpayAccountId: mockAccountId,
              razorpayAccountStatus: "ACTIVATED",
            } as any,
          });
        } catch (dbErr: any) {
          console.warn(`[DB Notice] Linked account save notice: ${dbErr.message}`);
        }

        return {
          success: true,
          accountId: mockAccountId,
          status: "ACTIVATED",
          message: "Razorpay Route Linked Account created (Sandbox Mode).",
        };
      }

      return {
        success: false,
        error: errorMsg,
        rawResponse: errData,
      };
    }
  },

  /**
   * 2. Split payment & transfer seller share with strict T+7 settlement hold
   * Endpoint: POST /v1/payments/{payment_id}/transfers
   */
  async transferPaymentWithT7Hold(params: RouteTransferParams): Promise<RouteTransferResult> {
    const { paymentId, sellerAccountId, amountInPaise, holdDays = 7, holdUntilDelivered = false, notes = {} } = params;
    const headers = getRazorpayAuthHeaders();

    if (!paymentId) {
      throw new Error("Razorpay Payment ID is required for Route transfer");
    }
    if (!sellerAccountId) {
      throw new Error("Seller Razorpay Linked Account ID (acc_xxx) is required for Route transfer");
    }
    if (amountInPaise <= 0) {
      throw new Error("Transfer amount must be greater than zero");
    }

    // Calculate T+7 Unix Timestamp (Exact 7 days from now)
    const holdDurationSeconds = holdDays * 24 * 60 * 60;
    const holdUntilUnix = Math.floor(Date.now() / 1000) + holdDurationSeconds;
    const holdUntilDate = new Date(holdUntilUnix * 1000);

    const payload = {
      transfers: [
        {
          account: sellerAccountId,
          amount: Math.round(amountInPaise),
          currency: "INR",
          on_hold: 1, // Hold funds during return window
          // Mall / C-Cart orders: no release date yet; it's set to delivery + T+N when delivered.
          ...(holdUntilDelivered ? {} : { on_hold_until: holdUntilUnix }),
          notes: {
            ...notes,
            settlementCycle: `T+${holdDays}`,
            platform: "Cikka Marketplace",
          },
        },
      ],
    };

    try {
      console.log(`[Razorpay Route Transfer] Initiating T+${holdDays} transfer: ₹${(amountInPaise / 100).toFixed(2)} to ${sellerAccountId} on payment ${paymentId}`);
      const response = await axios.post(`${RAZORPAY_BASE_URL}/payments/${paymentId}/transfers`, payload, {
        headers,
        timeout: 15000,
      });

      const transfers = response.data?.items || response.data?.transfers || [];
      const firstTransfer = transfers[0] || response.data;
      const transferId = firstTransfer?.id;
      if (!transferId) {
        // Never invent a transfer id: the settlement would be stored as ON_HOLD with nothing behind it.
        return { success: false, error: "Razorpay did not return a transfer id" } as any;
      }

      return {
        success: true,
        transferId,
        amount: firstTransfer?.amount ? firstTransfer.amount / 100 : amountInPaise / 100,
        currency: firstTransfer?.currency || "INR",
        onHold: true,
        holdUntil: holdUntilDelivered ? undefined : holdUntilDate,
        status: firstTransfer?.status || "processed",
        message: holdUntilDelivered
          ? `Transfer on hold until delivery + T+${holdDays}`
          : `Transfer scheduled with T+${holdDays} hold until ${holdUntilDate.toISOString()}`,
        rawResponse: response.data,
      };
    } catch (err: any) {
      const errData = err.response?.data;
      const errorMsg = errData?.error?.description || err.message || "Failed to initiate Razorpay Route transfer";
      console.warn(`[Razorpay Route Transfer Notice] ${errorMsg}`);

      // Sandbox Fallback
      const isTestKey = (process.env.RAZORPAY_KEY_ID || "").startsWith("rzp_test");
      if (isTestKey || config.isDevelopment || config.isTest) {
        const mockTransferId = `trf_test_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`;
        console.log(`[Razorpay Route - Sandbox Transfer] Simulated T+${holdDays} transfer ID: ${mockTransferId} (Hold until ${holdUntilDate.toLocaleDateString()})`);

        return {
          success: true,
          transferId: mockTransferId,
          amount: amountInPaise / 100,
          currency: "INR",
          onHold: true,
          holdUntil: holdUntilDate,
          status: "processed",
          message: `[Sandbox] Transfer scheduled with T+${holdDays} hold until ${holdUntilDate.toISOString()}`,
        };
      }

      return {
        success: false,
        error: errorMsg,
        rawResponse: errData,
      };
    }
  },

  /**
   * 2b. Direct transfer from Cikka's own Razorpay balance to a seller's linked account (NOT tied to a
   * customer payment). Used for C-Cart payouts where the buyer only pays the platform fee.
   * Endpoint: POST /v1/transfers. Idempotent via notes.referenceKey (looked up first, see findTransferByReference).
   * Never fabricates a success in live mode; sandbox mock ids are returned only with rzp_test keys / test env.
   */
  async createDirectTransfer(params: DirectTransferParams): Promise<RouteTransferResult> {
    const { sellerAccountId, amountInPaise, referenceKey, holdUntil, holdUntilDelivered = false, notes = {} } = params;
    const headers = getRazorpayAuthHeaders();
    if (!referenceKey) throw new Error("referenceKey is required for a direct transfer (idempotency)");
    if (!sellerAccountId) throw new Error("Seller Razorpay Linked Account ID (acc_xxx) is required");
    if (!(amountInPaise > 0)) throw new Error("Transfer amount must be greater than zero");

    const existing = await this.findTransferByReference(sellerAccountId, referenceKey);
    if (existing) {
      return {
        success: true,
        transferId: existing.transferId,
        amount: existing.amountPaise / 100,
        currency: "INR",
        onHold: existing.onHold,
        message: "Existing transfer found for this reference; not creating a duplicate.",
      };
    }

    const holdUntilUnix = holdUntil ? Math.floor(holdUntil.getTime() / 1000) : undefined;
    const hold = holdUntilDelivered || (holdUntilUnix !== undefined && holdUntilUnix * 1000 > Date.now());
    const payload: any = {
      account: sellerAccountId,
      amount: Math.round(amountInPaise),
      currency: "INR",
      notes: { ...notes, referenceKey, platform: "Cikka Marketplace" },
      ...(hold ? { on_hold: 1, ...(holdUntilDelivered || !holdUntilUnix ? {} : { on_hold_until: holdUntilUnix }) } : {}),
    };

    try {
      console.log(`[Razorpay Direct Transfer] ₹${(amountInPaise / 100).toFixed(2)} -> ${sellerAccountId} ref=${referenceKey} hold=${hold}`);
      const response = await axios.post(`${RAZORPAY_BASE_URL}/transfers`, payload, { headers, timeout: 15000 });
      const transferId = response.data?.id;
      if (!transferId) {
        return { success: false, error: "Razorpay returned no transfer id", rawResponse: response.data };
      }
      return {
        success: true,
        transferId,
        amount: (response.data?.amount ?? amountInPaise) / 100,
        currency: response.data?.currency || "INR",
        onHold: hold,
        holdUntil: hold && holdUntilUnix && !holdUntilDelivered ? new Date(holdUntilUnix * 1000) : undefined,
        status: response.data?.status,
        rawResponse: response.data,
      };
    } catch (err: any) {
      const errData = err.response?.data;
      const errorMsg = errData?.error?.description || err.message || "Failed to create direct Razorpay transfer";
      console.warn(`[Razorpay Direct Transfer Notice] ${errorMsg}`);
      const isTestKey = (process.env.RAZORPAY_KEY_ID || config.razorpayKeyId || "").startsWith("rzp_test");
      if (isTestKey || config.isTest) {
        return {
          success: true,
          transferId: `trf_test_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`,
          amount: amountInPaise / 100,
          currency: "INR",
          onHold: hold,
          status: "processed",
          message: "[Sandbox] direct transfer simulated",
        };
      }
      return { success: false, error: errorMsg, rawResponse: errData };
    }
  },

  /** Existing transfer on a payment for this order (double-pay guard for Mall payout retries). Null if none / lookup failed. */
  async findPaymentTransferByOrder(paymentId: string, orderNumber: string): Promise<{ transferId: string; onHold: boolean } | null> {
    try {
      const response = await axios.get(`${RAZORPAY_BASE_URL}/payments/${paymentId}/transfers`, { headers: getRazorpayAuthHeaders(), timeout: 15000 });
      const hit = (response.data?.items || []).find((t: any) => t?.notes?.orderNumber === orderNumber);
      return hit ? { transferId: String(hit.id), onHold: Boolean(hit.on_hold) } : null;
    } catch (err: any) {
      console.warn(`[Razorpay Route] payment transfer lookup failed for ${orderNumber}: ${err.response?.data?.error?.description || err.message}`);
      return null;
    }
  },

  /** Existing transfer to this account carrying notes.referenceKey (double-pay guard). Null if none / lookup failed. */
  async findTransferByReference(sellerAccountId: string, referenceKey: string): Promise<{ transferId: string; amountPaise: number; onHold: boolean } | null> {
    try {
      const response = await axios.get(`${RAZORPAY_BASE_URL}/transfers`, {
        headers: getRazorpayAuthHeaders(),
        params: { recipient: sellerAccountId, count: 100 },
        timeout: 15000,
      });
      const hit = (response.data?.items || []).find((t: any) => t?.notes?.referenceKey === referenceKey);
      return hit ? { transferId: String(hit.id), amountPaise: Number(hit.amount), onHold: Boolean(hit.on_hold) } : null;
    } catch (err: any) {
      console.warn(`[Razorpay Route] transfer lookup failed for ${referenceKey}: ${err.response?.data?.error?.description || err.message}`);
      return null;
    }
  },

  /** Razorpay fee/tax (rupees) charged on a captured payment. Best effort: null when unavailable. */
  async fetchPaymentFeeTax(paymentId: string): Promise<{ fee: number; tax: number } | null> {
    if (!paymentId) return null;
    try {
      const response = await axios.get(`${RAZORPAY_BASE_URL}/payments/${paymentId}`, { headers: getRazorpayAuthHeaders(), timeout: 15000 });
      const fee = Number(response.data?.fee);
      const tax = Number(response.data?.tax);
      if (!Number.isFinite(fee) || !Number.isFinite(tax)) return null;
      return { fee: fee / 100, tax: tax / 100 };
    } catch (err: any) {
      console.warn(`[Razorpay] fee lookup failed for ${paymentId}: ${err.response?.data?.error?.description || err.message}`);
      return null;
    }
  },

  /**
   * 3. Release transfer hold early (or when settlement is finalized)
   * Endpoint: PATCH /v1/transfers/{transfer_id}
   */
  async releaseTransferHold(transferId: string): Promise<{ success: boolean; transfer?: any; error?: string }> {
    if (!transferId) throw new Error("Transfer ID is required to release hold");

    const headers = getRazorpayAuthHeaders();

    try {
      console.log(`[Razorpay Route] Releasing hold for transfer ${transferId}`);
      const response = await axios.patch(
        `${RAZORPAY_BASE_URL}/transfers/${transferId}`,
        { on_hold: 0 },
        { headers, timeout: 15000 }
      );

      return {
        success: true,
        transfer: response.data,
      };
    } catch (err: any) {
      const errData = err.response?.data;
      const errorMsg = errData?.error?.description || err.message || "Failed to release transfer hold";

      // Sandbox simulated release
      if (transferId.startsWith("trf_test") || config.isDevelopment || config.isTest) {
        console.log(`[Razorpay Route - Sandbox] Transfer ${transferId} hold released successfully.`);
        return { success: true, transfer: { id: transferId, on_hold: false, status: "settled" } };
      }

      return { success: false, error: errorMsg };
    }
  },

  /**
   * 4. Update transfer hold until date (e.g. recalculated on actual delivery)
   * Endpoint: PATCH /v1/transfers/{transfer_id}
   */
  async updateTransferHoldUntil(transferId: string, holdUntilDate: Date): Promise<{ success: boolean; transfer?: any; error?: string }> {
    if (!transferId) throw new Error("Transfer ID is required to update hold");

    const headers = getRazorpayAuthHeaders();
    const holdUntilUnix = Math.floor(holdUntilDate.getTime() / 1000);

    try {
      console.log(`[Razorpay Route] Updating hold for transfer ${transferId} to ${holdUntilDate.toISOString()} (${holdUntilUnix})`);
      const response = await axios.patch(
        `${RAZORPAY_BASE_URL}/transfers/${transferId}`,
        { on_hold: 1, on_hold_until: holdUntilUnix },
        { headers, timeout: 15000 }
      );

      return {
        success: true,
        transfer: response.data,
      };
    } catch (err: any) {
      const errData = err.response?.data;
      const errorMsg = errData?.error?.description || err.message || "Failed to update transfer hold";

      // Sandbox simulated update
      if (transferId.startsWith("trf_test") || config.isDevelopment || config.isTest) {
        console.log(`[Razorpay Route - Sandbox] Transfer ${transferId} hold updated to ${holdUntilDate.toISOString()}.`);
        return { success: true, transfer: { id: transferId, on_hold: true, on_hold_until: holdUntilUnix } };
      }

      return { success: false, error: errorMsg };
    }
  },

  /**
   * 5. Reverse a transfer on customer product return or cancellation
   * Endpoint: POST /v1/transfers/{transfer_id}/reversals
   */
  async reverseTransfer(transferId: string, amountInPaise?: number, reason?: string, extraNotes?: Record<string, string>): Promise<ReversalResult> {
    if (!transferId) throw new Error("Transfer ID is required to execute reversal");

    const headers = getRazorpayAuthHeaders();
    const payload: any = {
      notes: { reason: reason || "Order Return / Replacement", ...(extraNotes || {}) },
    };

    if (amountInPaise && amountInPaise > 0) {
      payload.amount = Math.round(amountInPaise);
    } else {
      payload.reverse_all = 1;
    }

    try {
      console.log(`[Razorpay Route Reversal] Reversing transfer ${transferId}`);
      const response = await axios.post(`${RAZORPAY_BASE_URL}/transfers/${transferId}/reversals`, payload, {
        headers,
        timeout: 15000,
      });

      return {
        success: true,
        reversalId: response.data?.id,
        transferId,
        amount: response.data?.amount ? response.data.amount / 100 : undefined,
        message: "Transfer reversed successfully.",
      };
    } catch (err: any) {
      const errData = err.response?.data;
      const errorMsg = errData?.error?.description || err.message || "Failed to reverse Route transfer";

      if (transferId.startsWith("trf_test") || config.isDevelopment || config.isTest) {
        return {
          success: true,
          reversalId: `rev_test_${Date.now()}`,
          transferId,
          message: "[Sandbox] Transfer reversal simulated successfully.",
        };
      }

      return { success: false, error: errorMsg };
    }
  },

  /** Existing reversal of a transfer carrying notes.reversalKey (retry safety for partial reversals). Null if none / lookup failed. */
  async findReversalByKey(transferId: string, reversalKey: string): Promise<{ reversalId: string; amountPaise: number } | null> {
    if (!transferId || transferId.startsWith("trf_test")) return null;
    try {
      const response = await axios.get(`${RAZORPAY_BASE_URL}/transfers/${transferId}/reversals`, {
        headers: getRazorpayAuthHeaders(),
        params: { count: 100 },
        timeout: 15000,
      });
      const hit = (response.data?.items || []).find((r: any) => r?.notes?.reversalKey === reversalKey);
      return hit ? { reversalId: String(hit.id), amountPaise: Number(hit.amount) } : null;
    } catch (err: any) {
      console.warn(`[Razorpay Route] reversal lookup failed for ${transferId}: ${err.response?.data?.error?.description || err.message}`);
      return null;
    }
  },

  /**
   * 5. Fetch Transfer details & bank settlement status
   * Endpoint: GET /v1/transfers/{transfer_id}
   */
  async fetchTransferDetails(transferId: string): Promise<any> {
    const headers = getRazorpayAuthHeaders();

    try {
      const response = await axios.get(`${RAZORPAY_BASE_URL}/transfers/${transferId}`, {
        headers,
        timeout: 15000,
      });
      return response.data;
    } catch (err: any) {
      if (transferId.startsWith("trf_test") || config.isDevelopment || config.isTest) {
        return {
          id: transferId,
          status: "processed",
          settlement_status: "settled",
          recipient_settlement_id: `setl_mock_${Date.now()}`,
          utr: `RZP${Date.now().toString().slice(-8)}`,
        };
      }
      throw err;
    }
  },

  /**
   * 6. Verify incoming Razorpay Webhook signature
   */
  verifyWebhookSignature(rawBody: string | Buffer, signature: string): boolean {
    const webhookSecret = process.env.RAZORPAY_WEBHOOK_SECRET;
    if (!signature || !webhookSecret) return false;

    const bodyString = typeof rawBody === "string" ? rawBody : rawBody.toString("utf-8");
    const expectedSignature = crypto
      .createHmac("sha256", webhookSecret)
      .update(bodyString)
      .digest("hex");

    try {
      return crypto.timingSafeEqual(
        Buffer.from(expectedSignature, "utf-8"),
        Buffer.from(signature, "utf-8")
      );
    } catch {
      return expectedSignature === signature;
    }
  },
};
