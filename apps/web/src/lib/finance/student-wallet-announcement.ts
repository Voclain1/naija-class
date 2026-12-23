// One-time student wallet announcement for owner/admin/bursar.
// Dismissal is a non-sensitive UI preference keyed by school + user, like
// the setup introduction and logo reminder: it shows once per person on
// this browser, never gates navigation, and carries no finance data.
export const STUDENT_WALLET_ANNOUNCEMENT_ROLES = ["owner", "admin", "bursar"] as const;

export function studentWalletAnnouncementKey(schoolId: string, userId: string): string {
  return `schoolkit:student-wallet-announcement:v1:${schoolId}:${userId}`;
}

export function canSeeStudentWalletAnnouncement(roleKeys: readonly string[]): boolean {
  return roleKeys.some((key) =>
    (STUDENT_WALLET_ANNOUNCEMENT_ROLES as readonly string[]).includes(key),
  );
}
