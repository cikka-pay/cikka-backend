import { Router } from "express";
import * as c from "../controllers/admin-notifications.controller";
import { uploadNotificationImageHandler } from "../controllers/files.controller";
import { createUpload, handleMulterError, IMAGE_MIMES } from "../middleware/upload.middleware";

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

// Campaign photo (multipart field "file"). /uploads/* only accepts seller and app-user tokens.
const campaignImage = createUpload({ field: "file", maxSizeMB: 5, allowedMimes: IMAGE_MIMES }).single;
router.post("/media", campaignImage, uploadNotificationImageHandler);
router.use(handleMulterError);

export default router;
