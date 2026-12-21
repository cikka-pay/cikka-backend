import { config } from "../config/env";
import { prisma } from "../config/prisma";
import { razorpayService } from "./razorpay.service";
import { requirePhone } from "../utils/buyerPhone";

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
  /** Where the card may appear. Default PAY (credit only; debit/prepaid/unknown never land in PAY). */
  savedFor?: "PAY" | "MALL";
}

export type CardKind = "credit" | "debit" | "prepaid" | "unknown";
export type SavedForScope = "PAY" | "MALL";

/** Razorpay card.type (credit|debit|prepaid) -> our normalised kind. Anything else is 'unknown'. */
export function normalizeCardType(t: unknown): CardKind {
  const v = typeof t === "string" ? t.trim().toLowerCase() : "";
  return v === "credit" || v === "debit" || v === "prepaid" ? v : "unknown";
}

/** Cikka Pay is credit-only: only a proven credit card may be saved for PAY. */
export function scopeForCardKind(kind: CardKind): SavedForScope {
  return kind === "credit" ? "PAY" : "MALL";
}

export class DebitNotAllowedInPayError extends Error {
  code = "DEBIT_NOT_ALLOWED_IN_PAY";
  constructor() {
    super("Debit and prepaid cards cannot be added to Cikka Pay. They can be saved for Mall checkout only.");
  }
}

const FAKE_TOKEN_PREFIX_RE = /^token_(hq|hdfc|icici|axis)_/;

const MAX_ACTIVE_CARDS_PER_USER = 20;

export function isRealRazorpayToken(tokenId?: string | null): tokenId is string {
  return Boolean(tokenId && /^token_/.test(tokenId) && !FAKE_TOKEN_PREFIX_RE.test(tokenId));
}

async function revokeLegacyFakeTokens(params: {
  userId?: string;
  phone?: string | null;
  last4: string;
}): Promise<boolean> {
  const cleanLast4 = String(params.last4 || "").slice(-4);
  if (!cleanLast4) return false;
  const cleanPhone = params.phone ? String(params.phone).replace(/\D/g, "").slice(-10) : null;
  const ownerFilters: any[] = [];
  if (params.userId) ownerFilters.push({ userId: params.userId });
  if (cleanPhone) ownerFilters.push({ phone: cleanPhone });
  if (params.phone && params.phone !== cleanPhone) ownerFilters.push({ phone: params.phone });
  if (ownerFilters.length === 0) return false;

  const legacyRows = await prisma.userSavedCard.findMany({
    where: {
      AND: [
        { OR: ownerFilters },
        { last4: cleanLast4 },
        { status: "ACTIVE" },
      ],
    },
  });

  const fakeIds = legacyRows
    .filter((r) => !isRealRazorpayToken(r.razorpayTokenId))
    .map((r) => r.id);
  const hadDefault = legacyRows.some((r) => !isRealRazorpayToken(r.razorpayTokenId) && r.isDefault);

  if (fakeIds.length > 0) {
    await prisma.userSavedCard.updateMany({
      where: { id: { in: fakeIds } },
      data: { status: "REVOKED", isDefault: false },
    });
  }
  return hadDefault;
}

/** Fill/upgrade type + scope of an existing row from the authoritative Razorpay card entity. */
function existingTypeUpdate(existing: { cardType?: string | null; savedFor?: string | null }, kind: CardKind, forcePay = false) {
  const out: { cardType?: string; savedFor?: string } = {};
  if (kind !== "unknown" && (existing.cardType || "").toLowerCase() !== kind) out.cardType = kind;
  const was = (existing.cardType || "").toLowerCase();
  // MALL -> PAY only when a card of unknown type is later proven credit (or the user explicitly adds it to Pay as credit).
  if (existing.savedFor === "MALL" && kind === "credit" && (forcePay || was === "unknown")) out.savedFor = "PAY";
  // A debit/prepaid token can never sit in PAY.
  if (existing.savedFor === "PAY" && (kind === "debit" || kind === "prepaid") && was !== "debit" && was !== "prepaid") out.savedFor = "MALL";
  return out;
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
  async getSavedCards(phone: string = "", userId?: string, scope: "pay" | "mall" = "pay") {
    if (!phone && !userId) return [];
    // Owner scope: cards linked to this user, plus legacy phone-only rows for the
    // user's own (DB-verified) phone. Callers must pass the authenticated identity.
    const whereClause: any = userId ? (phone ? { OR: [{ userId }, { userId: null, phone }] } : { userId }) : { phone };

    const cards = await prisma.userSavedCard.findMany({
      where: {
        ...whereClause,
        status: "ACTIVE",
        // Cikka Pay deck / bill fetch / card art: PAY-scope credit cards only. Mall: every active token.
        ...(scope === "pay" ? { savedFor: "PAY", cardType: { equals: "credit", mode: "insensitive" } } : {}),
      },
      orderBy: [{ isDefault: "desc" }, { createdAt: "desc" }],
    });

    // Always prefer real Razorpay tokens over legacy local token_hq_* placeholders
    return cards.sort((a, b) => {
      const aReal = isRealRazorpayToken(a.razorpayTokenId) ? 1 : 0;
      const bReal = isRealRazorpayToken(b.razorpayTokenId) ? 1 : 0;
      if (aReal !== bReal) return bReal - aReal;
      return 0;
    });
  },

  /**
   * 2a. Sync all real Razorpay card tokens for a customer into UserSavedCard
   * and revoke any stale local placeholder (token_hq_*) rows for the same last4.
   */
  async syncCustomerTokens(params: {
    userId?: string;
    phone?: string | null;
    customerId: string;
  }) {
    if (!params.customerId || !params.customerId.startsWith("cust_")) return [];
    const tokens = await razorpayService.fetchCustomerTokens(params.customerId);
    console.log("[Razorpay syncCustomerTokens]", {
      customerId: params.customerId,
      tokenCount: tokens.length,
    });
    if (!tokens.length) return [];

    const cleanPhone = params.phone ? String(params.phone).replace(/\D/g, "").slice(-10) : null;
    const synced: any[] = [];

    for (const t of tokens) {
      const tokenId = t?.id ? String(t.id) : "";
      const last4 = String(t?.card?.last4 || "").slice(-4);
      if (!isRealRazorpayToken(tokenId) || !last4) continue;

      const hadDefault = await revokeLegacyFakeTokens({
        userId: params.userId,
        phone: cleanPhone,
        last4,
      });

      const existing = await prisma.userSavedCard.findUnique({
        where: { razorpayTokenId: tokenId },
      });

      const kind = normalizeCardType(t?.card?.type);

      if (existing) {
        // A card the user removed stays removed: Razorpay still listing the token must never bring it back.
        if (existing.status === "REVOKED") continue;
        const updated = await prisma.userSavedCard.update({
          where: { id: existing.id },
          data: {
            userId: existing.userId || params.userId || null,
            phone: existing.phone || cleanPhone || null,
            razorpayCustomerId: params.customerId,
            status: "ACTIVE",
            ...(hadDefault ? { isDefault: true } : {}),
            ...existingTypeUpdate(existing, kind),
          },
        });
        synced.push(updated);
      } else {
        const created = await prisma.userSavedCard.create({
          data: {
            userId: params.userId || null,
            phone: cleanPhone || null,
            razorpayCustomerId: params.customerId,
            razorpayTokenId: tokenId,
            bankName: t.card?.issuer || t.bank || "Card",
            cardNetwork: t.card?.network || "Unknown",
            cardType: kind,
            savedFor: scopeForCardKind(kind),
            last4,
            cardholderName: t.card?.name || "Cikka Member",
            expiryMonth: t.card?.expiry_month ? String(t.card.expiry_month).padStart(2, "0") : null,
            expiryYear: t.card?.expiry_year ? String(t.card.expiry_year).slice(-2) : null,
            isDefault: hadDefault,
            status: "ACTIVE",
          },
        });
        synced.push(created);
      }
    }
    return synced;
  },

  /**
   * 2b. Sync real Razorpay token_id from a completed payment (RBI CoF Tokenisation)
   */
  async syncTokenFromPayment(params: {
    userId?: string;
    phone?: string;
    paymentId: string;
    cardholderName?: string;
    /** PAY = Cikka Pay tokenise flow (credit only). MALL = Mall checkout payment (needs saveRequested). */
    purpose?: "PAY" | "MALL";
    /** Explicit "Save card" tick from the buyer (server-side decision input; MALL purpose only). */
    saveRequested?: boolean;
  }) {
    const purpose = params.purpose || "PAY";
    if (!params.paymentId || !params.paymentId.startsWith("pay_")) return null;
    const details = await razorpayService.fetchPaymentDetails(params.paymentId);
    console.log("[Razorpay Payment Details]", {
      paymentId: params.paymentId,
      method: details?.method || null,
      status: details?.status || null,
      rzpCustomerId: details?.customer_id || null,
      rzpTokenId: details?.token_id || null,
      last4: details?.card?.last4 || null,
    });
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
    const cardNetwork = details.card?.network || "Unknown";
    // Authoritative type: Razorpay's payment card entity, never a client-claimed value.
    const kind = normalizeCardType(details.card?.type);
    const expiryMonth = details.card?.expiry_month ? String(details.card.expiry_month) : undefined;
    const expiryYear = details.card?.expiry_year ? String(details.card.expiry_year).slice(-2) : undefined;

    const hadDefault = await revokeLegacyFakeTokens({
      userId: params.userId,
      phone: cleanPhone || params.phone,
      last4,
    });

    const existing = await prisma.userSavedCard.findUnique({
      where: { razorpayTokenId: tokenId },
    });

    // Mall payment WITHOUT the Save tick: never persist or keep a token for it. A pre-existing saved row
    // (1-tap payment with an already saved card) is left exactly as it is.
    if (purpose === "MALL" && !params.saveRequested) {
      if (existing && existing.status === "ACTIVE") return existing;
      if (customerId?.startsWith("cust_") && tokenId.startsWith("token_")) {
        await razorpayService.deleteCustomerToken(customerId, tokenId).catch(() => false);
      }
      return null;
    }

    // Cikka Pay is credit-only: a known debit/prepaid card is rejected (token revoked); unknown is Mall-only.
    if (purpose === "PAY" && (kind === "debit" || kind === "prepaid")) {
      if (!existing && customerId?.startsWith("cust_") && tokenId.startsWith("token_")) {
        await razorpayService.deleteCustomerToken(customerId, tokenId).catch(() => false);
      }
      throw new DebitNotAllowedInPayError();
    }
    const savedFor: SavedForScope = scopeForCardKind(kind);

    if (existing) {
      return prisma.userSavedCard.update({
        where: { id: existing.id },
        data: {
          userId: existing.userId || params.userId || null,
          phone: existing.phone || cleanPhone || null,
          razorpayCustomerId: customerId || existing.razorpayCustomerId,
          status: "ACTIVE",
          ...(hadDefault ? { isDefault: true } : {}),
          ...existingTypeUpdate(existing, kind, purpose === "PAY"),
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
        cardType: kind,
        savedFor,
        last4,
        cardholderName: params.cardholderName || "Cikka Member",
        expiryMonth: expiryMonth || null,
        expiryYear: expiryYear || null,
        isDefault: hadDefault,
        status: "ACTIVE",
      },
    });
  },

  /**
   * 3. Tokenize & Save New Card (RBI CoF compliant - No raw PAN stored)
   */
  async saveCardToken(data: SaveTokenDTO) {
    const phone = requirePhone(data.phone);
    const kind = normalizeCardType(data.cardType);
    const savedFor: SavedForScope = data.savedFor === "MALL" ? "MALL" : "PAY";
    // Server-side guard: a PAY-scope row can never be a known debit/prepaid card.
    if (savedFor === "PAY" && (kind === "debit" || kind === "prepaid")) throw new DebitNotAllowedInPayError();
    // Unknown type at save time => Mall-only until a later sync proves credit.
    const effectiveScope: SavedForScope = savedFor === "PAY" && kind !== "credit" ? "MALL" : savedFor;
    const customerId = data.razorpayCustomerId || (await this.getOrCreateCustomer(phone));

    // Records without a Razorpay token are "card on file" entries for bill tracking only: payment
    // paths require a real token (isRealRazorpayToken), so they can never be charged. Keep them
    // deduplicated and bounded so they cannot be spammed.
    if (!data.razorpayTokenId) {
      const ownerWhere = data.userId ? { OR: [{ userId: data.userId }, { userId: null, phone }] } : { phone };
      const existing = await prisma.userSavedCard.findFirst({
        where: { AND: [ownerWhere, { status: "ACTIVE", last4: data.last4, bankName: { equals: data.bankName, mode: "insensitive" } }] },
      });
      if (existing) return existing;
      const active = await prisma.userSavedCard.count({ where: { AND: [ownerWhere, { status: "ACTIVE" }] } });
      if (active >= MAX_ACTIVE_CARDS_PER_USER) throw new Error("Card limit reached. Remove a card before adding another.");
    }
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
        cardType: kind,
        savedFor: effectiveScope,
        last4: data.last4,
        cardholderName: data.cardholderName || "Cikka Member",
        expiryMonth: data.expiryMonth || null,
        expiryYear: data.expiryYear || null,
        isDefault: Boolean(data.isDefault),
        status: "ACTIVE",
      },
    });

    return saved;
  },

  /**
   * 4. Revoke / Delete Card Token
   */
  /**
   * Remove Card: revokes the card (and any other active record of the same card for this user)
   * and deletes its real Razorpay token, so it is gone from Cikka Pay and Cikka Mall.
   */
  async deleteCardToken(id: string, owner: { userId: string; phone: string | null }, last4?: string) {
    const ownerWhere = owner.phone
      ? { OR: [{ userId: owner.userId }, { userId: null, phone: owner.phone }] }
      : { userId: owner.userId };
    const target =
      (await prisma.userSavedCard.findFirst({ where: { AND: [{ id }, ownerWhere] } })) ||
      (last4 ? await prisma.userSavedCard.findFirst({ where: { AND: [ownerWhere, { last4, status: "ACTIVE" }] } }) : null);
    if (!target) return { count: 0, razorpayTokensDeleted: 0, razorpayTokensFailed: 0 };

    const sameCard = await prisma.userSavedCard.findMany({
      where: { AND: [ownerWhere, { last4: target.last4, status: "ACTIVE" }] },
    });
    const rows = [target, ...sameCard.filter((c) => c.id !== target.id)];

    let razorpayTokensDeleted = 0;
    let razorpayTokensFailed = 0;
    for (const row of rows) {
      if (isRealRazorpayToken(row.razorpayTokenId) && row.razorpayCustomerId?.startsWith("cust_")) {
        const ok = await razorpayService.deleteCustomerToken(row.razorpayCustomerId, row.razorpayTokenId);
        if (ok) razorpayTokensDeleted++;
        else razorpayTokensFailed++;
      }
    }
    const res = await prisma.userSavedCard.updateMany({
      where: { id: { in: rows.map((r) => r.id) } },
      data: { status: "REVOKED" },
    });
    return { count: res.count, razorpayTokensDeleted, razorpayTokensFailed };
  },
};
