import { Router } from "express";
import { requireAdminAuth } from "../middleware/auth.middleware";
import {
  supportAdminLogin,
  getSupportAdminMe,
  listSupportTickets,
  getSupportTicketDetail,
  replyToSupportTicket,
  resolveSupportTicket,
  listSupportUsers,
  getSupportUserDetail,
  listUserMovements,
  listReplyTemplates,
  createReplyTemplate,
  updateReplyTemplate,
  deleteReplyTemplate,
} from "../controllers/support.controller";

const router = Router();

router.post("/login", supportAdminLogin);

router.use(requireAdminAuth);

router.get("/me", getSupportAdminMe);
router.get("/tickets", listSupportTickets);
router.get("/tickets/:id", getSupportTicketDetail);
router.post("/tickets/:id/reply", replyToSupportTicket);
router.patch("/tickets/:id/resolve", resolveSupportTicket);

router.get("/users", listSupportUsers);
router.get("/users/:userId", getSupportUserDetail);
router.get("/activity", listUserMovements);

router.get("/templates", listReplyTemplates);
router.post("/templates", createReplyTemplate);
router.patch("/templates/:id", updateReplyTemplate);
router.delete("/templates/:id", deleteReplyTemplate);

export default router;

