import { NextFunction, Request, Response, Router } from "express";
import { requireUserAuth } from "../middleware/auth.middleware";
import {
  createUserTicket,
  getMyTickets,
  getMyTicketDetail,
  replyToMyTicket,
  streamUserSupportEvents,
  handleInboundSupportEmail,
  trackUserActivity,
} from "../controllers/support.controller";

const router = Router();

// Allow ?token= query param on SSE stream for EventSource clients without custom headers
const attachStreamToken = (req: Request, _res: Response, next: NextFunction) => {
  if (
    req.path === "/tickets/stream" &&
    !req.headers.authorization &&
    typeof req.query.token === "string" &&
    req.query.token.trim()
  ) {
    req.headers.authorization = `Bearer ${req.query.token.trim()}`;
  }
  next();
};

router.use(attachStreamToken);

router.post("/tickets", requireUserAuth, createUserTicket);
router.get("/tickets/my", requireUserAuth, getMyTickets);
router.get("/tickets/stream", requireUserAuth, streamUserSupportEvents);
router.get("/tickets/:id", requireUserAuth, getMyTicketDetail);
router.post("/tickets/:id/reply", requireUserAuth, replyToMyTicket);
router.post("/activity", requireUserAuth, trackUserActivity);
router.post("/inbound-email", handleInboundSupportEmail);

export default router;

