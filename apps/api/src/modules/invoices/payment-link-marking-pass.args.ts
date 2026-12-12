export interface StalePaymentLinkMarkingArgs {
  apply: boolean;
  schoolId: string;
  actorUserId?: string;
  actorSchoolId?: string;
}

/**
 * Operator CLI contract for the D-M06 marking pass. Dry-run is the default:
 * without `--apply` nothing is written and no actor is required. `--apply`
 * additionally requires an authorised operator actor (verified as an active
 * platform admin by the script) and an explicit confirmation repeating the
 * reviewed school id, so a copied command cannot silently mark the wrong
 * tenant. One school per invocation, mirroring the invoice-arm backfill.
 */
export function parseStalePaymentLinkMarkingArgs(args: string[]): StalePaymentLinkMarkingArgs {
  const apply = args.includes("--apply");
  const schoolIds = args
    .map((arg, index) => (arg === "--school-id" ? args[index + 1] : undefined))
    .filter((value): value is string => Boolean(value));
  if (schoolIds.length !== 1) {
    throw new Error(
      "Pass exactly one operator-reviewed --school-id <uuid>. The marking pass is one school per invocation.",
    );
  }
  const schoolId = schoolIds[0];
  const valueAfter = (flag: string): string | undefined => {
    const index = args.indexOf(flag);
    return index >= 0 ? args[index + 1] : undefined;
  };
  const actorUserId = valueAfter("--actor-user-id");
  const actorSchoolId = valueAfter("--actor-school-id");
  const confirmation = valueAfter("--confirm-school-id");
  if (apply && (!actorUserId || !actorSchoolId)) {
    throw new Error("--apply requires --actor-user-id and --actor-school-id for authorisation and audit.");
  }
  if (apply && confirmation !== schoolId) {
    throw new Error("--apply requires --confirm-school-id matching the reviewed --school-id.");
  }
  return { apply, schoolId, actorUserId, actorSchoolId };
}
