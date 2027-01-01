import { z } from "zod";
import { SCHOOL_PLANS, type SchoolPlan } from "../plans/index.js";

// PATCH /platform-admin/schools/:schoolId/pioneer — mark, end or revoke a
// school's pioneer period (Phase A). Pioneer is live entitlement (HR and
// Branches on the Free plan, see resolveEntitlement in plans/index.ts), so
// unlike the inert early-access marker every action here is transactional
// and audited with its from/to, and ending or revoking requires a reason.
//
//   mark    Start (or, while already active, re-assert) pioneer. The grant
//           stamp is the server's now — never caller-supplied, for the same
//           reason early-access accepts no timestamp: backdating "when we
//           promised this school pioneer access" is exactly the unverifiable
//           claim an audit trail exists to prevent. Re-marking while active
//           does NOT move the original grant stamp; it only adjusts the end
//           when `endsAt` is supplied (null = open-ended).
//   end     Keep the grant stamp, set the end (default: now; a future
//           `endsAt` schedules the end, a past one records when it ended).
//           The roster can then tell "was pioneer, finished" apart from
//           "never was".
//   revoke  Clear both stamps: the mark was a mistake and the school was
//           never entitled. The history survives in the audit rows.
//
// `endsAt` is an explicit instant (ISO datetime), never a bare date: the API
// compares instants, and a date-only value would silently pick a timezone.
// The Manage dialog converts the operator's chosen day to end-of-day Lagos.
export const platformAdminSetPioneerSchema = z
  .object({
    action: z.enum(["mark", "revoke", "end"]),
    /** Mark/end only. Null or absent on mark = open-ended; absent on end = now. */
    endsAt: z.string().datetime({ offset: true }).nullable().optional(),
    /** Required for revoke/end (enforced below and again in the service). */
    reason: z.string().trim().min(3).max(500).optional(),
    /** Phase B locked price, mark only; honoured after expiry. */
    lockedPlan: z.enum(SCHOOL_PLANS).nullable().optional(),
    lockedPricePerTermKobo: z.number().int().nonnegative().max(100_000_000).nullable().optional(),
  })
  .strict()
  .superRefine((input, ctx) => {
    if ((input.action === "revoke" || input.action === "end") && !input.reason) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["reason"],
        message: "A reason is required to end or revoke pioneer status.",
      });
    }
    if (input.action === "revoke" && input.endsAt !== undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["endsAt"],
        message: "endsAt does not apply to revoke; revoke clears both pioneer stamps.",
      });
    }
  });

export type PlatformAdminSetPioneerInput = z.infer<typeof platformAdminSetPioneerSchema>;

export interface PlatformAdminSetPioneerResponse {
  schoolId: string;
  pioneerGrantedAt: string | null;
  pioneerEndsAt: string | null;
  /** Pioneer period live right now, computed by the API (isPioneerActive). */
  pioneerActive: boolean;
  pioneerLockedPlan: SchoolPlan | null;
  pioneerLockedPricePerTermKobo: number | null;
}
