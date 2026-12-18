/**
 * KYB Stub — used when EXTERNAL_SERVICES_MODE=stub (default in dev/test).
 *
 * All verification calls return success for any input.
 */
import type {
  KybService,
  GstVerifyResult,
  PanVerifyResult,
  CinVerifyResult,
  BankVerifyResult,
} from "./kyb.interface";

export const kybStub: KybService = {
  async verifyGst(gstin: string): Promise<GstVerifyResult> {
    console.log(`[KYB STUB] GST verify: ${gstin} → valid`);
    return {
      valid: true,
      businessName: "Demo Business Pvt Ltd",
      state: "Maharashtra",
      type: "Regular",
    };
  },

  async verifyPan(pan: string): Promise<PanVerifyResult> {
    console.log(`[KYB STUB] PAN verify: ${pan} → valid`);
    return { valid: true, status: "Active", name: "Demo Business Pvt Ltd" };
  },

  async verifyCin(cin: string): Promise<CinVerifyResult> {
    console.log(`[KYB STUB] CIN verify: ${cin} → valid`);
    return { valid: true, companyName: "Demo Business Pvt Ltd", status: "Active" };
  },

  async verifyBank(ifsc: string, accountNumber: string): Promise<BankVerifyResult> {
    console.log(`[KYB STUB] Bank verify IFSC=${ifsc} → valid`);
    return { valid: true, bankName: "Demo Bank", holderName: "Demo Business Pvt Ltd" };
  },
};
