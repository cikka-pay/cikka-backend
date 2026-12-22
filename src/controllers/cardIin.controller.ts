import { Request, Response } from "express";
import { asyncHandler } from "../utils/asyncHandler";
import { isKnownCardArtId } from "../constants/cardArtIds";
import { allowedArtIdsFor, verifyArtUnlock, verifyTicket } from "../services/cardArtUnlock.service";
import { getLastIinFailureReason, getSuggestions, isValidIin, lookupIin, mapIssuerToBankId, recordVariantChoice } from "../services/cardIin.service";

const ART_ID_RE = /^[a-z0-9_]+$/;
export const isCardIinEnabled = () => String(process.env.CARD_IIN_ENABLED ?? "true").trim().toLowerCase() !== "false";

// PCI: the request body is never logged; a bad iin value is never echoed back.
const invalid = (res: Response) => res.status(400).json({ success: false, code: "INVALID_IIN" });

/** POST /api/cards/iin-lookup  { iin: "6-8 digits" } */
export const iinLookupHandler = asyncHandler(async (req: Request, res: Response) => {
  const iin = (req.body as any)?.iin;
  if (!isValidIin(iin)) return invalid(res);
  if (!isCardIinEnabled()) return res.status(503).json({ success: false, code: "IIN_UNAVAILABLE" });

  const r = await lookupIin(iin, req.user?.id);
  if (r.status === "not_found") return res.status(404).json({ success: false, code: "IIN_NOT_FOUND" });
  if (r.status === "unavailable") {
    const dev = process.env.NODE_ENV === "development" || process.env.NODE_ENV === "test";
    return res.status(503).json({ success: false, code: "IIN_UNAVAILABLE", ...(dev ? { debug: getLastIinFailureReason() } : {}) });
  }
  const i = r.info;
  return res.json({
    success: true,
    iin,
    network: i.network,
    type: i.type,
    subType: i.subType,
    issuerCode: i.issuerCode,
    issuerName: i.issuerName,
    bankId: mapIssuerToBankId(i.issuerCode, i.issuerName),
    international: i.international,
    source: r.source,
    suggestions: await getSuggestions(iin),
  });
});

/** POST /api/cards/variant-choice  { iin, artId } */
export const variantChoiceHandler = asyncHandler(async (req: Request, res: Response) => {
  const { iin, artId } = (req.body as any) || {};
  if (!isValidIin(iin)) return invalid(res);
  if (typeof artId !== "string" || artId.length > 80 || !ART_ID_RE.test(artId) || !isKnownCardArtId(artId)) {
    return res.status(400).json({ success: false, code: "INVALID_ART_ID" });
  }
  const t = (req.body as any)?.ticket;
  if (t !== undefined) {
    const v = verifyTicket(t, req.user!.id);
    if (!v || !allowedArtIdsFor(v.bankId).includes(artId)) return res.status(403).json({ success: false, code: "ART_NOT_ALLOWED" });
  }
  await recordVariantChoice(req.user!.id, iin, artId);
  return res.json({ success: true });
});

/** POST /api/cards/art-unlock/verify  { bin6, last4 } -> allowed art ids + signed ticket */
export const artUnlockVerifyHandler = asyncHandler(async (req: Request, res: Response) => {
  const { bin6, last4 } = (req.body as any) || {};
  const r = await verifyArtUnlock(req.user!.id, bin6, last4);
  if (!r.ok) return res.status(r.status).json({ success: false, code: r.code });
  return res.json({ success: true, bankId: r.bankId, network: r.network, allowedArtIds: r.allowedArtIds, ticket: r.ticket });
});
