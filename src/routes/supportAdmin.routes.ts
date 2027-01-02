import { staffLoginIpLimit, staffLoginIdentLimit } from "../middleware/apiLimits";
import { NextFunction, Request, Response, Router } from "express";
import { requireAdminAuth } from "../middleware/auth.middleware";
import {
  supportAdminLogin,
  getSupportAdminMe,
  requireSupportRole,
  requireSupportChannel,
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
import * as seller from "../controllers/sellerSupport.controller";

const router = Router();

const ALL_SUPPORT_ROLES = ["SUPER_ADMIN", "SUPPORT_LEAD", "SUPPORT_AGENT", "SUPPORT_VIEWER"];
const AGENT_AND_LEAD_ROLES = ["SUPER_ADMIN", "SUPPORT_LEAD", "SUPPORT_AGENT"];
const ADMIN_ONLY_ROLES = ["SUPER_ADMIN", "SUPPORT_LEAD"];

router.post("/login", staffLoginIpLimit, staffLoginIdentLimit, supportAdminLogin);

// Allow ?token= query param on SSE stream for browser EventSource clients
router.use((req: Request, _res: Response, next: NextFunction) => {
  if (
    (req.path === "/tickets/stream" || req.path === "/seller/tickets/stream") &&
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

// Seller support desk: same shapes as the app-user routes below, under /seller.
const sellerDesk = requireSupportChannel("SELLER");
const userDesk = requireSupportChannel("USER");
const view = [requireSupportRole(ALL_SUPPORT_ROLES), sellerDesk];
const act = [requireSupportRole(AGENT_AND_LEAD_ROLES), sellerDesk];
const manage = [requireSupportRole(ADMIN_ONLY_ROLES), sellerDesk];
router.get("/seller/tickets", view, seller.listTickets);
router.get("/seller/tickets/stream", view, seller.streamTickets);
router.get("/seller/tickets/:id", view, seller.getTicket);
router.post("/seller/tickets/:id/reply", act, seller.replyToTicket);
router.patch("/seller/tickets/:id/resolve", act, seller.resolveTicket);
router.patch("/seller/tickets/:id/status", act, seller.updateTicketStatus);
router.patch("/seller/tickets/:id/assign", manage, seller.assignTicket);
router.get("/seller/master/overview", manage, seller.getOverview);
router.get("/seller/templates", view, seller.listTemplates);
router.post("/seller/templates", manage, seller.createTemplate);
router.delete("/seller/templates/:id", manage, seller.deleteTemplate);
router.get("/tickets", requireSupportRole(ALL_SUPPORT_ROLES), userDesk, listSupportTickets);
router.get("/tickets/stream", requireSupportRole(ALL_SUPPORT_ROLES), userDesk, streamPanelSupportEvents);
router.get("/tickets/:id", requireSupportRole(ALL_SUPPORT_ROLES), userDesk, getSupportTicketDetail);
router.post("/tickets/:id/reply", requireSupportRole(AGENT_AND_LEAD_ROLES), userDesk, replyToSupportTicket);
router.patch("/tickets/:id/resolve", requireSupportRole(AGENT_AND_LEAD_ROLES), userDesk, resolveSupportTicket);
router.patch("/tickets/:id/status", requireSupportRole(AGENT_AND_LEAD_ROLES), userDesk, updateSupportTicketStatus);

router.get("/users", requireSupportRole(ALL_SUPPORT_ROLES), userDesk, listSupportUsers);
router.get("/users/:userId", requireSupportRole(ALL_SUPPORT_ROLES), userDesk, getSupportUserDetail);
router.get("/activity", requireSupportRole(ALL_SUPPORT_ROLES), userDesk, listUserMovements);

router.get("/templates", requireSupportRole(ALL_SUPPORT_ROLES), userDesk, listReplyTemplates);
router.post("/templates", requireSupportRole(ADMIN_ONLY_ROLES), userDesk, createReplyTemplate);
router.patch("/templates/:id", requireSupportRole(ADMIN_ONLY_ROLES), userDesk, updateReplyTemplate);
router.delete("/templates/:id", requireSupportRole(ADMIN_ONLY_ROLES), userDesk, deleteReplyTemplate);

router.get("/team", requireSupportRole(ADMIN_ONLY_ROLES), listSupportTeam);
router.post("/team", requireSupportRole(ADMIN_ONLY_ROLES), inviteSupportMember);
router.patch("/team/:id", requireSupportRole(ADMIN_ONLY_ROLES), updateSupportMember);
router.post("/team/:id/reset-password", requireSupportRole(ADMIN_ONLY_ROLES), resetSupportMemberPassword);
router.delete("/team/:id", requireSupportRole(ADMIN_ONLY_ROLES), deleteSupportMember);

router.get("/master/overview", requireSupportRole(ADMIN_ONLY_ROLES), userDesk, getMasterOverview);
router.patch("/tickets/:id/assign", requireSupportRole(ADMIN_ONLY_ROLES), userDesk, assignSupportTicket);
router.get("/email-previews", requireSupportRole(ALL_SUPPORT_ROLES), listEmailPreviews);
router.post("/email-previews/render", requireSupportRole(ALL_SUPPORT_ROLES), renderSupportTemplatePreview);

export default router;

