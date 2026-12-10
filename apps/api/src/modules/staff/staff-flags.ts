/**
 * Administrative changes to another person's sign-in email are OFF unless
 * `STAFF_ADMIN_EMAIL_CHANGE=on`. Until the pending-email verification workflow
 * exists (docs/modules/staff-management-v2.md, Stage B), changing the address
 * on an administrator's word alone would hand that mailbox's owner the account
 * through "Forgot password". Read per call so a switch-off needs no restart of
 * the tests; the production value is set once in the environment.
 */
export function adminEmailChangeEnabled(): boolean {
  return process.env.STAFF_ADMIN_EMAIL_CHANGE === "on";
}
