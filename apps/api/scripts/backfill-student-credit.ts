import { ConfigService } from "@nestjs/config";

import { withTenant } from "@school-kit/db";

import { FeatureSwitchesService } from "../src/common/features/feature-switches.service.js";
import { PaymentPlanService } from "../src/modules/payments/payment-plan.service.js";
import { parseStudentCreditBackfillArgs } from "../src/modules/payments/student-credit-backfill.args.js";
import {
  applyStudentCreditBackfill,
  planStudentCreditBackfill,
} from "../src/modules/payments/student-credit-backfill.js";
import { StudentCreditService } from "../src/modules/payments/student-credit.service.js";

// Operator backfill: existing unapplied exceptions -> student credit grants
// for ONE reviewed school (docs/modules/student-credit.md §7).
//
// Dry-run by default and safe with the school's student-credit switch off:
// it prints the plan (candidates, skipped rows with reasons, totals) and
// writes nothing. --apply requires a platform-admin actor, the exact
// school id typed back, and the switch ON for that school — this tool
// never enables the feature. Each batch is one tenant transaction through
// StudentCreditService.grantFromUnapplied, so grants are audited,
// exception-closing and idempotent; re-running continues the queue.
//
//   pnpm --filter @school-kit/api backfill-student-credit -- \
//     --school-id <uuid>
//   pnpm --filter @school-kit/api backfill-student-credit -- \
//     --school-id <uuid> --apply --confirm-school-id <uuid> \
//     --actor-user-id <uuid> --actor-school-id <uuid> [--limit 100]

async function main(): Promise<void> {
  const { apply, schoolId, actorUserId, actorSchoolId, limit } =
    parseStudentCreditBackfillArgs(process.argv.slice(2));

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

  const credit = new StudentCreditService(
    new FeatureSwitchesService(new ConfigService(process.env)),
    new PaymentPlanService(),
  );

  const result = await withTenant(schoolId, async (db) => {
    const school = await db.school.findUnique({
      where: { id: schoolId },
      select: { id: true },
    });
    if (!school) throw new Error(`School not found: ${schoolId}`);
    const config = await credit.config(db, schoolId);
    if (!apply) {
      const plan = await planStudentCreditBackfill(db, schoolId, limit);
      return {
        mode: "dry-run",
        studentCreditEnabled: config.enabled,
        note: config.enabled
          ? "No rows written. Repeat with --apply, the exact --confirm-school-id and a platform-admin actor to grant."
          : "No rows written. The student-credit switch is OFF for this school: review the plan now, enable the switch for the pilot school, then repeat with --apply.",
        plan,
      };
    }
    const applied = await applyStudentCreditBackfill(db, credit, {
      schoolId,
      actorUserId: actorUserId!,
      limit,
    });
    return { mode: "apply", studentCreditEnabled: config.enabled, ...applied };
  });

  console.info(JSON.stringify({ schoolId, ...result }, null, 2));
}

main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
