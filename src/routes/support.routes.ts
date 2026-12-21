import { Router } from "express";
import { requireUserAuth } from "../middleware/auth.middleware";
import { createUserTicket, getMyTickets, handleInboundSupportEmail, trackUserActivity } from "../controllers/support.controller";

const router = Router();

router.post("/tickets", requireUserAuth, createUserTicket);
router.get("/tickets/my", requireUserAuth, getMyTickets);
router.post("/activity", requireUserAuth, trackUserActivity);
router.post("/inbound-email", handleInboundSupportEmail);

export default router;

