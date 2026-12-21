// KYB (Know Your Business) Service Interface
// Powered by Signzy in production.

export interface GstVerifyResult {
  valid: boolean;
  businessName: string;
  state: string;
  type: string; // Regular | Composition | etc.
}

export interface CinVerifyResult {
  valid: boolean;
  companyName: string;
  status: string; // Active | Struck Off | etc.
}

export interface BankVerifyResult {
  valid: boolean;
  bankName: string;
  holderName?: string; // From penny drop
}

export interface KybService {
  verifyGst(gstin: string): Promise<GstVerifyResult>;
  verifyCin(cin: string): Promise<CinVerifyResult>;
  verifyBank(ifsc: string, accountNumber: string): Promise<BankVerifyResult>;
}
