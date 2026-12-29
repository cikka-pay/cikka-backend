import { Router } from "express";
import {
  getSavedCardsHandler,
  saveCardTokenHandler,
  deleteCardTokenHandler,
  tokenizeOrderHandler,
  tokenizeCompleteHandler,
  updateCardNetworkHandler,
  updateCardArtHandler,
} from "../controllers/cards.controller";
import { iinLookupHandler, variantChoiceHandler, artUnlockVerifyHandler } from "../controllers/cardIin.controller";
import { createRateLimiter } from "../middleware/rateLimit.middleware";
import { requireUserAuth } from "../middleware/auth.middleware";

const router = Router();

// Saved cards are personal financial data: always require the user JWT.
router.use(requireUserAuth);

// Card Art only (IIN/BIN lookup): 30 req/min per user. Must stay before DELETE /:id.
const iinLimiter = createRateLimiter({
  windowMs: 60_000,
  max: 30,
  key: (req) => (req.user?.id ? `iin:${req.user.id}` : null),
  body: { success: false, code: "RATE_LIMITED" },
});
// Per-IP ceiling on top of the per-user one (a script cannot dodge it with many accounts from one host).
const iinIpLimiter = createRateLimiter({
  windowMs: 60_000,
  max: 90,
  key: (req) => (req.ip ? `iinip:${req.ip}` : null),
  body: { success: false, code: "RATE_LIMITED" },
});
router.post("/iin-lookup", iinIpLimiter, iinLimiter, iinLookupHandler);
router.post("/art-unlock/verify", iinIpLimiter, iinLimiter, artUnlockVerifyHandler);
router.post("/variant-choice", iinLimiter, variantChoiceHandler);

// Card Art follows the account (design only, owner-scoped). Before /:id routes.
router.patch("/art", updateCardArtHandler);

// Card Art: store the network detected from the IIN (owner-scoped by card id + user id).
router.patch("/:id/network", updateCardNetworkHandler);

// GET saved tokenized cards
router.get("/saved", getSavedCardsHandler);
router.get("/", getSavedCardsHandler);

// POST save card
router.post("/save", saveCardTokenHandler);

// Save Card for 1-Tap Payments (Razorpay hosted checkout)
router.post("/tokenize/order", tokenizeOrderHandler);
router.post("/tokenize/complete", tokenizeCompleteHandler);

// DELETE revoke token
router.delete("/:id", deleteCardTokenHandler);

export default router;
