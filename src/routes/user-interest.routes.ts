import { Router } from "express";
import { requireUserAuth } from "../middleware/auth.middleware";
import { recordInterestEvents } from "../controllers/user-interest.controller";

const router = Router();
router.post("/", requireUserAuth, recordInterestEvents);
export default router;
