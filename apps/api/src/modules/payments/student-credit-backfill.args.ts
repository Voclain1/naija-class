export interface StudentCreditBackfillArgs {
  apply: boolean;
  schoolId: string;
  actorUserId?: string;
  actorSchoolId?: string;
  /** Open unapplied exceptions examined per invocation (one batch). */
  limit: number;
}

export const STUDENT_CREDIT_BACKFILL_DEFAULT_LIMIT = 100;
export const STUDENT_CREDIT_BACKFILL_MAX_LIMIT = 500;

const VALUE_FLAGS = new Set([
  "--school-id",
  "--confirm-school-id",
  "--actor-user-id",
  "--actor-school-id",
  "--limit",
]);

function valuesAfter(args: string[], flag: string): string[] {
  return args
    .map((arg, index) => (arg === flag ? args[index + 1] : undefined))
    .filter((value): value is string => Boolean(value));
}

/**
 * Operator arguments for the student-credit backfill
 * (docs/modules/student-credit.md §7). Dry-run is the default and needs
 * only the one reviewed school; --apply additionally requires the
 * platform-admin actor (for audit) and the exact school id typed back as
 * confirmation — the invoice-arm / paystack-split backfill pattern.
 * Unknown flags are rejected rather than ignored, so a mistyped --apply
 * can never be mistaken for a real apply (or vice versa).
 */
export function parseStudentCreditBackfillArgs(args: string[]): StudentCreditBackfillArgs {
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (arg === "--apply") continue;
    if (VALUE_FLAGS.has(arg)) {
      index += 1; // skip the flag's value
      continue;
    }
    throw new Error(`Unknown argument: ${arg}. See docs/modules/student-credit.md §7.`);
  }

  const apply = args.includes("--apply");
  const schoolIds = valuesAfter(args, "--school-id");
  if (schoolIds.length !== 1) {
    throw new Error(
      "Pass exactly one operator-reviewed --school-id <uuid>. The backfill is one school per invocation.",
    );
  }
  const schoolId = schoolIds[0]!;

  const limits = valuesAfter(args, "--limit");
  if (limits.length > 1) {
    throw new Error("Pass --limit at most once.");
  }
  const limit = limits.length === 0
    ? STUDENT_CREDIT_BACKFILL_DEFAULT_LIMIT
    : Number(limits[0]);
  if (!Number.isInteger(limit) || limit < 1 || limit > STUDENT_CREDIT_BACKFILL_MAX_LIMIT) {
    throw new Error(
      `--limit must be a whole number between 1 and ${STUDENT_CREDIT_BACKFILL_MAX_LIMIT}.`,
    );
  }

  const actorUserId = valuesAfter(args, "--actor-user-id")[0];
  const actorSchoolId = valuesAfter(args, "--actor-school-id")[0];
  const confirmation = valuesAfter(args, "--confirm-school-id")[0];
  if (apply && (!actorUserId || !actorSchoolId)) {
    throw new Error("--apply requires --actor-user-id and --actor-school-id for audit.");
  }
  if (apply && confirmation !== schoolId) {
    throw new Error("--apply requires --confirm-school-id matching the reviewed --school-id.");
  }
  return { apply, schoolId, actorUserId, actorSchoolId, limit };
}
