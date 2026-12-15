import { Router } from "express";
import * as c from "../controllers/profile-completion.controller";
import { requireUserAuth } from "../middleware/auth.middleware";

const router = Router();
router.use(requireUserAuth);

router.get("/", c.getStatus);
router.patch("/", c.updateDetails);
router.post("/alternate-phone/send-otp", c.altSendOtp);
router.post("/alternate-phone/verify", c.altVerifyOtp);
router.delete("/alternate-phone", c.altRemove);

export default router;
