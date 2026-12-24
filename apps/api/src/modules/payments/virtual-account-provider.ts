// Virtual-account plug-in rail (docs/modules/collection-alternative.md).
// DISABLED: no provider is registered and nothing may create an account
// until an issuer confirms in writing — name-enquiry format, the lawful
// minors/BVN structure, a test account and bank-app screenshots. When one
// does, it implements this adapter and credits land in the same wallet
// ledger through the same inbound-credit matching as direct transfers.

export interface VirtualAccountCapabilities {
  provider: string;
  /** Parents see school + student name on name enquiry. */
  studentNameOnEnquiry: boolean;
  /** Minors without BVN/NIN can be issued under school/aggregator KYC. */
  minorsWithoutBvn: boolean;
  anyAmount: boolean;
  perCreditFeeKobo: number | null;
  accountCap: number | null;
}

export interface VirtualAccountCreditEvent {
  provider: string;
  providerTransactionId: string;
  accountNumber: string;
  amountKobo: number;
  payerName: string;
  narration: string;
  creditedAt: Date;
}

export interface VirtualAccountProvider {
  capabilities(): VirtualAccountCapabilities;
  createAccount(input: {
    schoolId: string; studentId: string; displayName: string; reference: string;
  }): Promise<{ accountNumber: string; displayName: string; bankName: string; providerRef: string }>;
  deactivateAccount(providerRef: string): Promise<void>;
  verifyWebhookSignature(rawBody: string, signature: string): boolean;
  parseCreditEvent(payload: unknown): VirtualAccountCreditEvent | null;
}

/** Registry stays empty until a verified issuer is plugged in. */
export const VIRTUAL_ACCOUNT_PROVIDERS: VirtualAccountProvider[] = [];

export function virtualAccountRailEnabled(): boolean {
  return VIRTUAL_ACCOUNT_PROVIDERS.length > 0;
}
