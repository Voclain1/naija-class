import { Injectable } from "@nestjs/common";

import { withTenant } from "@school-kit/db";
import {
  resolveSchoolBankDetails,
  SETTLEMENT_SECTION_LABELS,
  type PortalBankDetailsResponse,
} from "@school-kit/types";

import type { GuardianAuthContext } from "../../common/auth/guardian-auth-context";

@Injectable()
export class PortalBankDetailsService {
  // GET /portal/bank-details — the guardian's OWN school only. The school id
  // comes from the guardian session, never from the request, so there is no
  // id here for a guardian to swap for another school's.
  //
  // No withGuardian(): these details are the school's, displayed on purpose
  // to its parents, and do not belong to any one child.
  async getForGuardian(guardianCtx: GuardianAuthContext): Promise<PortalBankDetailsResponse> {
    const { school, sections } = await withTenant(guardianCtx.schoolId, async (db) => ({
      school: await db.school.findUnique({
        where: { id: guardianCtx.schoolId },
        select: {
          bankName: true,
          bankAccountName: true,
          bankAccountNumber: true,
          bankDetailsEnabled: true,
        },
      }),
      sections: await db.schoolSettlementAccount.findMany({
        where: { schoolId: guardianCtx.schoolId },
        orderBy: { section: "asc" },
      }),
    }));

    // Resolved HERE, not in the portal page. See PortalBankDetailsResponse:
    // a school that has filled in an account but not switched it on must not
    // send those digits to a parent's browser at all.
    const resolvedSections = sections.flatMap((row) => {
      const bankTransfer = resolveSchoolBankDetails(row);
      return bankTransfer
        ? [{ section: row.section, label: SETTLEMENT_SECTION_LABELS[row.section], bankTransfer }]
        : [];
    });
    return {
      // Any configured section suppresses the unlabelled school-level
      // account: it may be the other section's bank.
      bankTransfer: sections.length ? null : resolveSchoolBankDetails(school),
      sections: resolvedSections,
    };
  }
}
