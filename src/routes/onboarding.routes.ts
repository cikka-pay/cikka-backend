import { Router } from "express";
import {
  getOnboardingState,
  getMerchantAgreement,
  updateStep1,
  updateStep2,
  verifyGst,
  verifyPan,
  verifyCin,
  updateStep3,
  updateStep4,
  verifyBank,
  updateStep5,
  uploadLogo,
  removeLogo,
  updateStep6,
  submitApplication,
  validateDomain,
} from "../controllers/onboarding.controller";
import { requireAuth } from "../middleware/auth.middleware";
import { validate } from "../middleware/validate.middleware";
import { updateStep3Schema } from "../validations/onboarding.validation";
import { uploadLogo as uploadLogoMiddleware, handleMulterError } from "../middleware/upload.middleware";
import { checkPennyDropRateLimit } from "../services/pennydrop-limiter.service";

const router = Router();

// Domain & URL validator utility (open to onboarding users)
router.post("/validate-domain", validateDomain);


// All other onboarding endpoints require the user to be authenticated
router.use(requireAuth);

router.get("/", getOnboardingState);
router.get("/agreement", getMerchantAgreement);
router.post("/submit", submitApplication);

// Step 1: Business Info
router.patch("/step/1", updateStep1);

// Step 2: Legal / KYB
router.patch("/step/2", updateStep2);
router.post("/kyb/verify-gst", verifyGst);
router.post("/kyb/verify-pan", verifyPan);
router.post("/kyb/verify-cin", verifyCin);

// Step 3: Authorized Signatory
router.patch("/step/3", validate({ body: updateStep3Schema }), updateStep3);

// Step 4: Bank Account
router.patch("/step/4", updateStep4);
router.post("/kyb/verify-bank", checkPennyDropRateLimit, verifyBank);

// Step 5: Brand & Logistics
router.patch("/step/5", updateStep5);
// Logo upload — multer parses multipart/form-data, populates req.file
router.post("/upload/logo", uploadLogoMiddleware, uploadLogo, handleMulterError);
router.delete("/upload/logo", removeLogo);
router.delete("/logo", removeLogo);


// Step 6: Agreements
router.patch("/step/6", updateStep6);

export default router;
