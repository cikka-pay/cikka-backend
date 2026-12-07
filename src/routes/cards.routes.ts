import { Router } from "express";
import {
  getSavedCardsHandler,
  saveCardTokenHandler,
  deleteCardTokenHandler,
} from "../controllers/cards.controller";
import { requireUserAuth } from "../middleware/auth.middleware";

const router = Router();

// Saved cards are personal financial data: always require the user JWT.
router.use(requireUserAuth);

// GET saved tokenized cards
router.get("/saved", getSavedCardsHandler);
router.get("/", getSavedCardsHandler);

// POST tokenize & save card
router.post("/save", saveCardTokenHandler);
router.post("/tokenize", saveCardTokenHandler);

// DELETE revoke token
router.delete("/:id", deleteCardTokenHandler);

export default router;
