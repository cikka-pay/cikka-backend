import { staffLoginIpLimit, staffLoginIdentLimit } from "../middleware/apiLimits";
import { NextFunction, Request, Response, Router } from "express";
import { requireAdminAuth } from "../middleware/auth.middleware";
import {
  supportAdminLogin,
  getSupportAdminMe,
  requireSupportRole,
  listSupportTickets,
  streamPanelSupportEvents,
  getSupportTicketDetail,
  replyToSupportTicket,
  resolveSupportTicket,
  updateSupportTicketStatus,
  listSupportUsers,
  getSupportUserDetail,
  listUserMovements,
  listReplyTemplates,
  createReplyTemplate,
  updateReplyTemplate,
  deleteReplyTemplate,
  listSupportTeam,
  inviteSupportMember,
  updateSupportMember,
  resetSupportMemberPassword,
  deleteSupportMember,
  getMasterOverview,
  assignSupportTicket,
  listEmailPreviews,
  renderSupportTemplatePreview,
} from "../controllers/support.controller";

const router = Router();

const ALL_SUPPORT_ROLES = ["SUPER_ADMIN", "SUPPORT_LEAD", "SUPPORT_AGENT", "SUPPORT_VIEWER"];
const AGENT_AND_LEAD_ROLES = ["SUPER_ADMIN", "SUPPORT_LEAD", "SUPPORT_AGENT"];
const ADMIN_ONLY_ROLES = ["SUPER_ADMIN", "SUPPORT_LEAD"];

router.post("/login", staffLoginIpLimit, staffLoginIdentLimit, supportAdminLogin);

// Allow ?token= query param on SSE stream for browser EventSource clients
router.use((req: Request, _res: Response, next: NextFunction) => {
  if (
    req.path === "/tickets/stream" &&
    !req.headers.authorization &&
    typeof req.query.token === "string" &&
    req.query.token.trim()
  ) {
    req.headers.authorization = `Bearer ${req.query.token.trim()}`;
  }
  next();
});

router.use(requireAdminAuth);

router.get("/me", getSupportAdminMe);
router.get("/tickets", requireSupportRole(ALL_SUPPORT_ROLES), listSupportTickets);
router.get("/tickets/stream", requireSupportRole(ALL_SUPPORT_ROLES), streamPanelSupportEvents);
router.get("/tickets/:id", requireSupportRole(ALL_SUPPORT_ROLES), getSupportTicketDetail);
router.post("/tickets/:id/reply", requireSupportRole(AGENT_AND_LEAD_ROLES), replyToSupportTicket);
router.patch("/tickets/:id/resolve", requireSupportRole(AGENT_AND_LEAD_ROLES), resolveSupportTicket);
router.patch("/tickets/:id/status", requireSupportRole(AGENT_AND_LEAD_ROLES), updateSupportTicketStatus);

router.get("/users", requireSupportRole(ALL_SUPPORT_ROLES), listSupportUsers);
router.get("/users/:userId", requireSupportRole(ALL_SUPPORT_ROLES), getSupportUserDetail);
router.get("/activity", requireSupportRole(ALL_SUPPORT_ROLES), listUserMovements);

router.get("/templates", requireSupportRole(ALL_SUPPORT_ROLES), listReplyTemplates);
router.post("/templates", requireSupportRole(ADMIN_ONLY_ROLES), createReplyTemplate);
router.patch("/templates/:id", requireSupportRole(ADMIN_ONLY_ROLES), updateReplyTemplate);
router.delete("/templates/:id", requireSupportRole(ADMIN_ONLY_ROLES), deleteReplyTemplate);

router.get("/team", requireSupportRole(ADMIN_ONLY_ROLES), listSupportTeam);
router.post("/team", requireSupportRole(ADMIN_ONLY_ROLES), inviteSupportMember);
router.patch("/team/:id", requireSupportRole(ADMIN_ONLY_ROLES), updateSupportMember);
router.post("/team/:id/reset-password", requireSupportRole(ADMIN_ONLY_ROLES), resetSupportMemberPassword);
router.delete("/team/:id", requireSupportRole(ADMIN_ONLY_ROLES), deleteSupportMember);

router.get("/master/overview", requireSupportRole(ADMIN_ONLY_ROLES), getMasterOverview);
router.patch("/tickets/:id/assign", requireSupportRole(ADMIN_ONLY_ROLES), assignSupportTicket);
router.get("/email-previews", requireSupportRole(ALL_SUPPORT_ROLES), listEmailPreviews);
router.post("/email-previews/render", requireSupportRole(ALL_SUPPORT_ROLES), renderSupportTemplatePreview);

export default router;

