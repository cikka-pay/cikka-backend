import axios from "axios";
import { config } from "../config/env";
import { prisma } from "../config/prisma";
import { razorpayService } from "./razorpay.service";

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

export interface SaveTokenDTO {
  phone?: string;
  userId?: string;
  razorpayCustomerId?: string;
  razorpayTokenId?: string;
  bankName: string;
  cardNetwork: string;
  cardType?: string;
  last4: string;
  cardholderName?: string;
  expiryMonth?: string;
  expiryYear?: string;
  isDefault?: boolean;
}

export const razorpayTokenService = {
  /**
   * 1. Get or create Customer ID on Razorpay
   */
  async getOrCreateCustomer(phone: string, email: string = "customer@cikka.club", name: string = "Cikka Member"): Promise<string | null> {
    const cleanPhone = String(phone || "").replace(/\D/g, "").slice(-10);
    if (!/^[6-9]\d{9}$/.test(cleanPhone)) {
      return null;
    }
    const realId = await razorpayService.ensureCustomer({
      name,
      email,
      contact: cleanPhone,
    });
    if (realId && realId.startsWith("cust_")) {
      return realId;
    }
    return null;
  },

  /**
   * 2. Fetch all saved tokenized cards for the user (RBI CoF Compliant)
   */
  async getSavedCards(phone: string = "9876549812", userId?: string) {
    // Owner scope: cards linked to this user, plus legacy phone-only rows for the
    // user's own (DB-verified) phone. Callers must pass the authenticated identity.
    const whereClause: any = userId ? { OR: [{ userId }, { userId: null, phone }] } : { phone };

    const cards = await prisma.userSavedCard.findMany({
      where: {
        ...whereClause,
        status: "ACTIVE",
      },
      orderBy: [{ isDefault: "desc" }, { createdAt: "desc" }],
    });

    return cards;
  },

  /**
   * 2b. Sync real Razorpay token_id from a completed payment (RBI CoF Tokenisation)
   */
  async syncTokenFromPayment(params: {
    userId?: string;
    phone?: string;
    paymentId: string;
    cardholderName?: string;
  }) {
    if (!params.paymentId || !params.paymentId.startsWith("pay_")) return null;
    const details = await razorpayService.fetchPaymentDetails(params.paymentId);
      if (!details || details.method !== "card") {
        return null;
      }

      const customerId = details.customer_id ? String(details.customer_id) : null;
      const last4 = String(details.card?.last4 || "").slice(-4);
      let tokenId = details.token_id ? String(details.token_id) : "";

      // Fallback: Razorpay may attach the token to the customer before/without populating payment.token_id
      if (!tokenId && customerId && customerId.startsWith("cust_") && last4) {
        const custTokens = await razorpayService.fetchCustomerTokens(customerId);
        const matched = custTokens.find(
          (t: any) =>
            t?.id &&
            String(t.id).startsWith("token_") &&
            String(t?.card?.last4 || "").slice(-4) === last4
        );
        if (matched?.id) {
          tokenId = String(matched.id);
        }
      }

      if (!tokenId || !last4) {
        return null;
      }

      const cleanPhone = params.phone ? String(params.phone).replace(/\D/g, "").slice(-10) : undefined;
      const bankName = details.card?.issuer || "Card";
      const cardNetwork = details.card?.network || "Visa";
      const cardType = details.card?.type || "credit";
      const expiryMonth = details.card?.expiry_month ? String(details.card.expiry_month) : undefined;
      const expiryYear = details.card?.expiry_year ? String(details.card.expiry_year).slice(-2) : undefined;

      const existing = await prisma.userSavedCard.findUnique({
        where: { razorpayTokenId: tokenId },
      });

      if (existing) {
        return prisma.userSavedCard.update({
          where: { id: existing.id },
          data: {
            userId: existing.userId || params.userId || null,
            phone: existing.phone || cleanPhone || null,
            razorpayCustomerId: customerId || existing.razorpayCustomerId,
            status: "ACTIVE",
          },
        });
      }

      return prisma.userSavedCard.create({
        data: {
          userId: params.userId || null,
          phone: cleanPhone || null,
          razorpayCustomerId: customerId,
          razorpayTokenId: tokenId,
          bankName,
          cardNetwork,
          cardType,
          last4,
          cardholderName: params.cardholderName || "Cikka Member",
          expiryMonth: expiryMonth || null,
          expiryYear: expiryYear || null,
          isDefault: false,
          status: "ACTIVE",
        },
      });
    },

  /**
   * 3. Tokenize & Save New Card (RBI CoF compliant - No raw PAN stored)
   */
  async saveCardToken(data: SaveTokenDTO) {
      const phone = data.phone || "9876549812";
      const customerId = data.razorpayCustomerId || (await this.getOrCreateCustomer(phone));

      const tokenId = data.razorpayTokenId || `token_hq_${Date.now()}_${data.last4}`;

      if (data.isDefault) {
        await prisma.userSavedCard.updateMany({
          where: { phone },
          data: { isDefault: false },
        });
      }

      const saved = await prisma.userSavedCard.create({
        data: {
          phone,
          userId: data.userId || null,
          razorpayCustomerId: customerId,
          razorpayTokenId: tokenId,
          bankName: data.bankName,
          cardNetwork: data.cardNetwork,
          cardType: data.cardType || "credit",
          last4: data.last4,
          cardholderName: data.cardholderName || "Cikka Member",
          expiryMonth: data.expiryMonth || "12",
          expiryYear: data.expiryYear || "29",
          isDefault: Boolean(data.isDefault),
          status: "ACTIVE",
        },
      });

      return saved;
    },

  /**
   * 4. Revoke / Delete Card Token
   */
  async deleteCardToken(id: string, owner: { userId: string; phone: string | null }) {
      const ownerWhere = owner.phone
        ? { OR: [{ userId: owner.userId }, { userId: null, phone: owner.phone }] }
        : { userId: owner.userId };
      return prisma.userSavedCard.updateMany({
        where: { AND: [{ id }, ownerWhere] },
        data: { status: "REVOKED" },
      });
    },
  };
