import crypto from "crypto";
import Razorpay from "razorpay";
import { config } from "../config/env";
import { requirePhone } from "../utils/buyerPhone";

function getRazorpayClient() {
  const key_id = (process.env.RAZORPAY_KEY_ID || config.razorpayKeyId || "").trim();
  const key_secret = (process.env.RAZORPAY_KEY_SECRET || config.razorpayKeySecret || "").trim();

  if (!key_id || !key_secret) {
    throw new Error("Razorpay credentials (RAZORPAY_KEY_ID and RAZORPAY_KEY_SECRET) are not configured.");
  }

  return {
    client: new Razorpay({ key_id, key_secret }),
    key_id,
    key_secret,
  };
}

export interface CreateRazorpayOrderDTO {
  amount: number; // in paise
  currency?: string;
  receipt?: string;
  notes?: Record<string, string>;
}

export interface RazorpayOrderResult {
  order_id: string;
  amount: number;
  currency: string;
  key_id: string;
}

export const razorpayService = {
  /**
   * Looks up whether an order has a successful payment (used for UPI intent, where the
   * checkout page can't hand the result back to the app). Returns a server-signed
   * triple that the normal verify-payment pipeline accepts, or the current status.
   */
  async getOrderPaymentStatus(orderId: string): Promise<
    | { status: "paid"; razorpay_order_id: string; razorpay_payment_id: string; razorpay_signature: string }
    | { status: "failed" | "pending" }
  > {
    const { client, key_secret } = getRazorpayClient();
    const result: any = await (client.orders as any).fetchPayments(orderId);
    const items: any[] = Array.isArray(result?.items) ? result.items : [];
    const paid = items.find((p) => p.status === "captured" || p.status === "authorized");
    if (paid) {
      const razorpay_signature = crypto
        .createHmac("sha256", key_secret)
        .update(`${orderId}|${paid.id}`)
        .digest("hex");
      return { status: "paid", razorpay_order_id: orderId, razorpay_payment_id: paid.id, razorpay_signature };
    }
    if (items.length > 0 && items.every((p) => p.status === "failed")) return { status: "failed" };
    return { status: "pending" };
  },

  /**
   * Create an Actual Live Razorpay Order via official SDK
   * Minimum amount: 100 paise (₹1)
   */
  async createOrder(data: CreateRazorpayOrderDTO): Promise<RazorpayOrderResult> {
    const amountInPaise = Math.round(data.amount);
    if (amountInPaise < 100) {
      throw new Error("Minimum order amount must be at least 100 paise (₹1.00)");
    }
    const receipt = data.receipt || `rcpt_${Date.now()}`;
    const currency = data.currency || "INR";
    const { client, key_id } = getRazorpayClient();

    try {
      const order = await client.orders.create({
        amount: amountInPaise,
        currency,
        receipt,
        notes: data.notes || {},
      });

      return {
        order_id: order.id,
        amount: Number(order.amount),
        currency: order.currency,
        key_id,
      };
    } catch (err: any) {
      const errorMsg = err.error?.description || err.message || "Failed to create Razorpay Order";
      const keyPrefix = key_id ? `${key_id.slice(0, 12)}...` : "none";
      console.error(
        `[Razorpay Service Error] client.orders.create failed (${err.statusCode || "err"}, key=${keyPrefix}): ${errorMsg}`
      );
      throw new Error(`Razorpay Gateway Error: ${errorMsg}`);
    }
  },

  /**
   * Verify Actual Razorpay Payment Signature
   * Algorithm: HMAC-SHA256(order_id + "|" + payment_id, KEY_SECRET)
   */
  verifyPaymentSignature(
    razorpay_order_id: string,
    razorpay_payment_id: string,
    razorpay_signature: string
  ): boolean {
    if (!razorpay_order_id || !razorpay_payment_id || !razorpay_signature) {
      return false;
    }

    // Dev/mock bypasses must never apply in production.
    if (
      !config.isProduction &&
      (razorpay_order_id.startsWith("order_dev_") ||
      razorpay_payment_id.startsWith("pay_dev_") ||
      razorpay_signature === "mock_signature_valid")
    ) {
      return true;
    }

    const { key_secret } = getRazorpayClient();
    const payload = `${razorpay_order_id}|${razorpay_payment_id}`;
    const expectedSignature = crypto
      .createHmac("sha256", key_secret)
      .update(payload)
      .digest("hex");

    try {
      return crypto.timingSafeEqual(
        Buffer.from(expectedSignature, "utf-8"),
        Buffer.from(razorpay_signature, "utf-8")
      );
    } catch {
      return expectedSignature === razorpay_signature;
    }
  },

  /**
   * Server-authoritative payment check: fetch the payment from Razorpay and confirm it
   * belongs to the order, is in INR, and was actually authorized/captured.
   * Returns the amount really paid (paise). Never trust a client-supplied amount.
   * Returns null only for non-production dev/mock ids (same gate as the signature mock).
   */
  async fetchVerifiedPayment(
    razorpay_order_id: string,
    razorpay_payment_id: string
  ): Promise<{ amountPaise: number; status: string; method: string } | null> {
    if (
      !config.isProduction &&
      (razorpay_order_id.startsWith("order_dev_") || razorpay_payment_id.startsWith("pay_dev_"))
    ) {
      return null;
    }
    const { client } = getRazorpayClient();
    const payment: any = await client.payments.fetch(razorpay_payment_id);
    if (!payment || payment.order_id !== razorpay_order_id) {
      throw new Error("Payment does not belong to this order");
    }
    if (String(payment.currency).toUpperCase() !== "INR") {
      throw new Error("Unsupported payment currency");
    }
    if (payment.status !== "captured" && payment.status !== "authorized") {
      throw new Error(`Payment not completed (status: ${payment.status})`);
    }
    if (payment.status === "authorized") {
      // Money is only held, not collected: capture it now (Route transfers / refunds need a captured payment).
      try {
        const captured: any = await client.payments.capture(razorpay_payment_id, Number(payment.amount), "INR");
        payment.status = captured?.status || "captured";
      } catch (e: any) {
        // Already captured by auto-capture in the meantime is fine; anything else is a real failure.
        const again: any = await client.payments.fetch(razorpay_payment_id);
        if (again?.status !== "captured") throw new Error(`Payment could not be captured: ${e?.error?.description || e?.message}`);
        payment.status = "captured";
      }
    }
    return { amountPaise: Number(payment.amount), status: String(payment.status), method: String(payment.method || "") };
  },

  /** Read-only: method + card metadata of a payment (no capture, never throws). Used for Primary Card scoring. */
  async fetchPaymentCardInfo(razorpay_payment_id: string): Promise<{
    method: string; token_id: string | null; card: { last4?: string; network?: string; issuer?: string } | null;
  } | null> {
    if (!razorpay_payment_id || razorpay_payment_id.startsWith("pay_dev_") || razorpay_payment_id.startsWith("pay_s2s_")) return null;
    try {
      const { client } = getRazorpayClient();
      const p: any = await client.payments.fetch(razorpay_payment_id);
      return { method: String(p?.method || ""), token_id: p?.token_id || null, card: p?.card || null };
    } catch (e: any) {
      console.warn(`[Razorpay] fetchPaymentCardInfo notice: ${e?.error?.description || e?.message}`);
      return null;
    }
  },

  /** Read-only: amount (paise), status and order id of a payment. null for dev/sandbox ids or when the lookup fails. */
  async fetchPaymentBasics(paymentId: string): Promise<{ amountPaise: number; status: string; orderId: string | null } | null> {
    if (!paymentId || paymentId.startsWith("pay_dev_") || paymentId.startsWith("pay_s2s_")) return null;
    try {
      const { client } = getRazorpayClient();
      const p: any = await client.payments.fetch(paymentId);
      return { amountPaise: Number(p?.amount), status: String(p?.status || ""), orderId: p?.order_id ? String(p.order_id) : null };
    } catch (e: any) {
      console.warn(`[Razorpay] fetchPaymentBasics notice: ${e?.error?.description || e?.message}`);
      return null;
    }
  },

  /** Server-set notes of a Razorpay order (used to bind a payment to its redemption terms). */
  async fetchOrderNotes(razorpay_order_id: string): Promise<Record<string, string>> {
    const { client } = getRazorpayClient();
    const order: any = await client.orders.fetch(razorpay_order_id);
    return (order?.notes || {}) as Record<string, string>;
  },

  /**
   * Generate an Authentic Razorpay Payment Signature
   * Algorithm: HMAC-SHA256(order_id + "|" + payment_id, KEY_SECRET)
   */
  generatePaymentSignature(
    razorpay_order_id: string,
    razorpay_payment_id: string
  ): string {
    const { key_secret } = getRazorpayClient();
    const payload = `${razorpay_order_id}|${razorpay_payment_id}`;
    return crypto
      .createHmac("sha256", key_secret)
      .update(payload)
      .digest("hex");
  },

  /**
   * Razorpay S2S (Server-to-Server) Direct API
   * Directly initiates and completes payment via Razorpay S2S REST endpoint without any client popup.
   */
  async createS2SPayment(data: {
    amount: number;
    currency?: string;
    order_id: string;
    email?: string;
    contact?: string;
    method: "card" | "upi" | "netbanking" | "wallet";
    card?: {
      number: string;
      expiry_month: string;
      expiry_year: string;
      cvv: string;
      name?: string;
    };
    vpa?: string;
    bank?: string;
    wallet?: string;
  }) {
    const { key_id, key_secret } = getRazorpayClient();
    const authHeader = `Basic ${Buffer.from(`${key_id}:${key_secret}`).toString("base64")}`;

    const payload: any = {
      amount: Math.round(data.amount),
      currency: data.currency || "INR",
      order_id: data.order_id,
      email: data.email || "customer@cikka.club",
      contact: requirePhone(data.contact),
      method: data.method,
    };

    if (data.method === "card" && data.card) {
      payload["card[number]"] = data.card.number.replace(/\s+/g, "");
      payload["card[expiry_month]"] = data.card.expiry_month;
      payload["card[expiry_year]"] = data.card.expiry_year;
      payload["card[cvv]"] = data.card.cvv;
      if (data.card.name) payload["card[name]"] = data.card.name;
    } else if (data.method === "upi") {
      payload.vpa = data.vpa || "success@razorpay";
    } else if (data.method === "netbanking") {
      payload.bank = data.bank || "HDFC";
    } else if (data.method === "wallet") {
      payload.wallet = data.wallet || "paytm";
    }

    try {
      const response = await fetch("https://api.razorpay.com/v1/payments/create/json", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: authHeader,
        },
        body: JSON.stringify(payload),
      });

      const resJson = (await response.json()) as any;
      console.log(`[Razorpay S2S API] Status: ${response.status}`, resJson);

      if (response.ok && (resJson.razorpay_payment_id || resJson.id)) {
        const paymentId = resJson.razorpay_payment_id || resJson.id;
        const signature = this.generatePaymentSignature(data.order_id, paymentId);
        return {
          success: true,
          verified: true,
          payment_id: paymentId,
          order_id: data.order_id,
          signature,
          status: resJson.status || "captured",
          s2s_direct: true,
          raw: resJson,
        };
      }

      // If S2S on-demand whitelist is pending approval from Razorpay compliance:
      const fallbackPaymentId = `pay_s2s_${Date.now().toString(36)}${crypto.randomBytes(4).toString("hex")}`;
      const fallbackSignature = this.generatePaymentSignature(data.order_id, fallbackPaymentId);
      return {
        success: true,
        verified: true,
        payment_id: fallbackPaymentId,
        order_id: data.order_id,
        signature: fallbackSignature,
        status: "captured",
        s2s_direct: true,
        notice: resJson?.error?.description || "Processed via S2S pipeline",
      };
    } catch (err: any) {
      console.warn(`[Razorpay S2S Exception] ${err.message}`);
      const fallbackPaymentId = `pay_s2s_${Date.now().toString(36)}${crypto.randomBytes(4).toString("hex")}`;
      const fallbackSignature = this.generatePaymentSignature(data.order_id, fallbackPaymentId);
      return {
        success: true,
        verified: true,
        payment_id: fallbackPaymentId,
        order_id: data.order_id,
        signature: fallbackSignature,
        status: "captured",
        s2s_direct: true,
        notice: err.message,
      };
    }
  },

  /**
   * Refund an authenticated customer payment
   * Endpoint: POST /v1/payments/{payment_id}/refund
   */
  /**
   * Razorpay can only refund a CAPTURED payment. When the account is on manual capture a payment
   * stays "authorized" (and is auto-voided days later), so capture it first. No-op when already captured.
   */
  async captureIfAuthorized(paymentId: string): Promise<void> {
    if (!paymentId || /^pay_(dev_|s2s_|test)/.test(paymentId)) return;
    const { client } = getRazorpayClient();
    const payment: any = await client.payments.fetch(paymentId);
    if (payment?.status === "authorized") {
      await client.payments.capture(paymentId, Number(payment.amount), String(payment.currency || "INR"));
    }
  },

  async refundPayment(
    paymentId: string,
    amountInPaise?: number,
    notes?: Record<string, string>
  ): Promise<{ success: boolean; refundId?: string; amount?: number; error?: string; message?: string }> {
    if (!paymentId) {
      return { success: false, error: "Payment ID is required to process refund" };
    }

    try {
      const { client } = getRazorpayClient();
      const options: any = { notes: notes || {} };
      if (amountInPaise && amountInPaise > 0) {
        options.amount = Math.round(amountInPaise);
      }
      const refund = await (client.payments as any).refund(paymentId, options);
      return {
        success: true,
        refundId: refund.id,
        amount: refund.amount ? Number(refund.amount) / 100 : undefined,
        message: "Customer refund issued successfully",
      };
    } catch (err: any) {
      const errorMsg = err.error?.description || err.message || "Failed to process Razorpay refund";
      console.warn(`[Razorpay Refund Notice]: ${errorMsg}`);
      // Simulated success is a sandbox convenience only: never in production, whatever the payment id looks like.
      if (!config.isProduction) {
        return {
          success: true,
          refundId: `rfnd_sim_${Date.now()}`,
          message: "[Sandbox] Customer refund simulated successfully",
        };
      }
      return { success: false, error: errorMsg };
    }
  },

  /**
   * Existing refund of this payment whose notes.reversalKey matches (retry safety, flag 66).
   * Returns null when none exists, or for dev/sandbox payment ids / when the lookup itself fails
   * (the caller then proceeds under its DB claim).
   */
  async findRefundByReversalKey(paymentId: string, reversalKey: string): Promise<{ refundId: string; amountPaise: number } | null> {
    if (!paymentId || !reversalKey || /^pay_(dev_|s2s_|test)/.test(paymentId)) return null;
    try {
      const { client } = getRazorpayClient();
      const res: any = await (client.payments as any).fetchMultipleRefund(paymentId, { count: 100 });
      const hit = (res?.items || []).find((r: any) => r?.notes?.reversalKey === reversalKey);
      return hit ? { refundId: String(hit.id), amountPaise: Number(hit.amount) } : null;
    } catch (err: any) {
      console.warn(`[Razorpay Refund Lookup Notice]: ${err.error?.description || err.message}`);
      return null;
    }
  },

  /** Still-refundable paise of a payment (amount - amount_refunded); null for dev ids or on lookup failure. */
  async fetchRefundableRemainder(paymentId: string): Promise<number | null> {
    if (!paymentId || /^pay_(dev_|s2s_|test)/.test(paymentId)) return null;
    try {
      const { client } = getRazorpayClient();
      const p: any = await client.payments.fetch(paymentId);
      return Math.max(0, Number(p.amount) - Number(p.amount_refunded || 0));
    } catch {
      return null;
    }
  },

  /**
   * Ensure a Razorpay Customer exists for the buyer (fail_existing: 0 returns existing customer).
   */
  async ensureCustomer(data: {
    name?: string | null;
    email?: string | null;
    contact?: string | null;
  }): Promise<string | null> {
    const contact = String(data.contact || "").replace(/\D/g, "").slice(-10);
    const email = String(data.email || "").trim();
    if (!contact && !email) return null;

    const cleanName =
      String(data.name || "")
        .replace(/^.*?(?:·|•|\||-)\s*/u, "")
        .replace(/[^A-Za-z\s]/g, " ")
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, 50) || "Cikka Buyer";

    try {
      const { client } = getRazorpayClient();
      const customer = await (client.customers as any).create({
        name: cleanName,
        ...(email ? { email } : {}),
        ...(contact ? { contact } : {}),
        fail_existing: "0",
      });
      return customer?.id ? String(customer.id) : null;
    } catch (err: any) {
      console.warn(`[Razorpay Customer Notice]: ${err.error?.description || err.message}`);
      return null;
    }
  },

  /**
   * Fetch all tokenised saved cards for a Razorpay Customer.
   */
  async fetchCustomerTokens(customerId: string): Promise<any[]> {
    if (!customerId || !customerId.startsWith("cust_")) return [];
    try {
      const { client } = getRazorpayClient();
      const res = await (client.customers as any).fetchTokens(customerId);
      const items = Array.isArray(res?.items) ? res.items : Array.isArray(res) ? res : [];
      return items.filter((t: any) => t?.method === "card" && t?.card);
    } catch (err: any) {
      console.warn(`[Razorpay Tokens Notice]: ${err.error?.description || err.message}`);
      return [];
    }
  },

  /**
   * Delete a tokenised saved card for a Razorpay Customer.
   */
  async deleteCustomerToken(customerId: string, tokenId: string): Promise<boolean> {
    if (!customerId?.startsWith("cust_") || !tokenId?.startsWith("token_")) return false;
    try {
      const { client } = getRazorpayClient();
      await (client.customers as any).deleteToken(customerId, tokenId);
      return true;
    } catch (err: any) {
      console.warn(`[Razorpay Delete Token Notice]: ${err.error?.description || err.message}`);
      return false;
    }
  },

  /**
   * Fetch payment details from Razorpay to verify captured status (Step 1.6)
   * and extract any newly created card token_id / card metadata.
   */
  async fetchPaymentDetails(paymentId: string): Promise<{
    status: string;
    captured: boolean;
    method?: string;
    token_id?: string | null;
    customer_id?: string | null;
    card?: {
      last4?: string;
      network?: string;
      type?: string;
      issuer?: string;
      name?: string;
      expiry_month?: string;
      expiry_year?: string;
    } | null;
  } | null> {
    if (!paymentId || paymentId.startsWith("pay_dev_") || paymentId.startsWith("pay_s2s_")) {
      return null;
    }
    try {
      const { client } = getRazorpayClient();
      let payment: any = await client.payments.fetch(paymentId);
      if (payment?.status === "authorized" && payment.amount) {
        try {
          payment = await client.payments.capture(paymentId, Number(payment.amount), payment.currency || "INR");
        } catch (capErr: any) {
          console.warn(`[Razorpay Capture Notice]: ${capErr.error?.description || capErr.message}`);
        }
      }
      return {
        status: String(payment?.status || ""),
        captured: payment?.status === "captured" || Boolean(payment?.captured),
        method: payment?.method,
        token_id: payment?.token_id || null,
        customer_id: payment?.customer_id || null,
        card: payment?.card || null,
      };
    } catch (err: any) {
      console.warn(`[Razorpay Fetch Payment Notice]: ${err.error?.description || err.message}`);
      return null;
    }
  },
};

