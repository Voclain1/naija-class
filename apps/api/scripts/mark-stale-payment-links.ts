import { basePrisma, withTenant } from "@school-kit/db";

import { parseStalePaymentLinkMarkingArgs } from "../src/modules/invoices/payment-link-marking-pass.args.js";
import {
  applyStalePaymentLinkMarking,
  planStalePaymentLinkMarking,
} from "../src/modules/invoices/payment-link-marking-pass.js";

/**
 * PR #605 D-M06 operator entry point: mark historical LIVE payment links on
 * CANCELLED invoices ARCHIVE_PENDING (the C7 sweeper then archives them at
 * the provider). Dry-run by default — it prints the Q17 inventory for one
 * school and writes nothing. `--apply` requires an active platform-admin
 * operator actor plus `--confirm-school-id` repeating the reviewed school.
 *
 *   pnpm --filter @school-kit/api mark-stale-payment-links -- --school-id <uuid>
 *   pnpm --filter @school-kit/api mark-stale-payment-links -- --school-id <uuid> \
 *     --apply --actor-user-id <uuid> --actor-school-id <uuid> --confirm-school-id <uuid>
 */
async function main(): Promise<void> {
  const { apply, schoolId, actorUserId, actorSchoolId } = parseStalePaymentLinkMarkingArgs(
    process.argv.slice(2),
  );

  if (apply) {
    const actor = await withTenant(actorSchoolId!, (db) =>
      db.user.findFirst({
        where: { id: actorUserId!, schoolId: actorSchoolId!, isActive: true },
        select: { isPlatformAdmin: true },
      }),
    );
    if (!actor?.isPlatformAdmin) {
      throw new Error("The supplied actor must be an active platform-admin operator.");
    }
  }

  const result = await withTenant(schoolId, async (db) => {
    const school = await db.school.findUnique({ where: { id: schoolId }, select: { id: true } });
    if (!school) throw new Error(`School not found: ${schoolId}`);
    const plan = await planStalePaymentLinkMarking(db, schoolId);
    if (!apply) return { mode: "dry-run" as const, plan };
    const marking = await applyStalePaymentLinkMarking(db, schoolId, actorUserId!);
    return { mode: "apply" as const, plan, marking };
  });

  console.info(JSON.stringify(result, null, 2));
}

main()
  .catch((error: unknown) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(() => basePrisma.$disconnect());
