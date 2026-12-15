import { Router } from "express";
import {
  getSavedCardsHandler,
  saveCardTokenHandler,
  deleteCardTokenHandler,
  tokenizeOrderHandler,
  tokenizeCompleteHandler,
} from "../controllers/cards.controller";
import { requireUserAuth } from "../middleware/auth.middleware";

const router = Router();

// Saved cards are personal financial data: always require the user JWT.
router.use(requireUserAuth);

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
