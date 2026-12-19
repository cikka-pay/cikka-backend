import { Router } from "express";
import * as c from "../controllers/admin-notifications.controller";

// Mounted at /api/admin/notifications — admin JWT is enforced by the parent admin router.
const router = Router();
router.use(c.requireNotificationAdmin);

router.get("/overview", c.overview);
router.get("/audience", c.audience);
router.get("/bills", c.bills);
router.get("/analytics", c.analytics);

router.get("/templates", c.templates);
router.put("/templates/:key", c.updateTemplate);
router.post("/templates/:key/reset", c.resetTemplate);
router.post("/templates/:key/preview", c.previewTemplate);

router.get("/settings", c.getSettings);
router.put("/settings", c.putSettings);

router.get("/campaigns", c.campaigns);
router.post("/campaigns", c.postCampaign);
router.post("/campaigns/:id/cancel", c.postCancelCampaign);

export default router;
