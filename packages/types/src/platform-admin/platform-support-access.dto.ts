import { z } from "zod";

// Platform support access (2026-12-26, docs/modules/platform-support-access.md).
// A super-admin may enter ONE school for guided setup only: reason required,
// 60-minute session, setup permissions only. The raw token is returned once
// to the web proxy, which stores it in the HttpOnly staff cookie; it is
// never persisted (only its sha256 hash) and never logged.
export const platformSupportAccessSchema = z.object({
  reason: z.string().trim().min(10).max(500),
}).strict();
export type PlatformSupportAccessInput = z.infer<typeof platformSupportAccessSchema>;

export interface PlatformSupportAccessResponse {
  token: string;
  supportSessionId: string;
  schoolId: string;
  schoolName: string;
  schoolSlug: string;
  scope: "SETUP";
  expiresAt: string;
  ownerNotified: boolean;
}

export interface SupportAccessMeDto {
  supportSessionId: string;
  schoolId: string;
  schoolName: string;
  scope: "SETUP";
  reason: string;
  expiresAt: string;
}
