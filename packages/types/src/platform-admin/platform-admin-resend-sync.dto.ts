// Platform-admin Resend audience sync (2026-12-22): registered school
// owners + setup-call bookers into Resend segments. Counts only ever cross
// this boundary — no email address is returned to the console or audited.
export interface PlatformAdminResendSyncCounts {
  schoolsScanned: number;
  schoolsExcluded: number;
  ownerContacts: number;
  setupCallContacts: number;
  /** Distinct emails after dedupe across both sources. */
  contacts: number;
  excludedTestOrInvalid: number;
  excludedOptedOut: number;
  /** Already in Resend (null when Resend could not be read). */
  existingInResend: number | null;
  newToResend: number | null;
  /** Existing contacts Resend marks unsubscribed; sync never resubscribes. */
  unsubscribedPreserved: number | null;
  resendConfigured: boolean;
  /** Machine code only, e.g. RESEND_RESTRICTED_KEY; never the key/message. */
  resendError: string | null;
}

export interface PlatformAdminResendSyncResult extends PlatformAdminResendSyncCounts {
  dryRun: boolean;
  created: number;
  updated: number;
  segmentAdds: number;
  failed: number;
  segments: string[];
}
