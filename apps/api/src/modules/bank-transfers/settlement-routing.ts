import type { PrismaClient } from "@school-kit/db";
import {
  parseDisabledFeatures,
  settlementSectionForStage,
  type SettlementSection,
} from "@school-kit/types";

import type { SchoolTransferRow } from "./bank-transfer-availability.js";
import { completeDestination } from "./bank-transfer-destination.js";

// Section settlement routing (docs/modules/section-settlement-routing.md).
//
// THE one place that answers "where does this invoice's / student's money
// go?". Every checkout surface resolves through here so they cannot disagree:
//
//   - Section row configured  -> that row alone. Incomplete/disabled means
//     the method is unavailable for that section (fail closed). Falling back
//     to the school-level account would send Secondary money to the
//     Nursery/Primary account — the harm this module exists to stop.
//   - No section row (or no stage can be derived) -> the school-level fields
//     on the School row, exactly as before this module existed.
//
// Stage derivation for an invoice: the issuance-time class-arm snapshot
// first, then the student's enrollment for the invoice's term, then the
// student's most recent enrollment. Wallet/collection surfaces have no
// invoice, so they use the most recent enrollment.

export interface RoutedSettlement {
  /** Null when no stage could be derived (school-level routing). */
  section: SettlementSection | null;
  /** SECTION = a configured section row answered; SCHOOL = school-level fields. */
  source: "SECTION" | "SCHOOL";
  /** Shape evaluateAvailability() already understands. */
  transfer: SchoolTransferRow;
  paystack: {
    enabled: boolean;
    subaccountCode: string | null;
    splitCode: string | null;
  };
}

const SCHOOL_SELECT = {
  featureSwitches: true,
  directBankTransferEnabled: true,
  bankDetailsEnabled: true,
  bankName: true,
  bankAccountName: true,
  bankAccountNumber: true,
  paystackPaymentsEnabled: true,
  paystackSubaccountCode: true,
  paystackSplitCode: true,
} as const;

type SchoolRow = {
  featureSwitches: unknown;
  directBankTransferEnabled: boolean;
  bankDetailsEnabled: boolean;
  bankName: string | null;
  bankAccountName: string | null;
  bankAccountNumber: string | null;
  paystackPaymentsEnabled: boolean;
  paystackSubaccountCode: string | null;
  paystackSplitCode: string | null;
};

function fromSchool(school: SchoolRow, section: SettlementSection | null): RoutedSettlement {
  return {
    section,
    source: "SCHOOL",
    transfer: {
      featureSwitches: school.featureSwitches,
      directBankTransferEnabled: school.directBankTransferEnabled,
      bankDetailsEnabled: school.bankDetailsEnabled,
      bankName: school.bankName,
      bankAccountName: school.bankAccountName,
      bankAccountNumber: school.bankAccountNumber,
    },
    paystack: {
      enabled: school.paystackPaymentsEnabled,
      subaccountCode: school.paystackSubaccountCode,
      splitCode: school.paystackSplitCode,
    },
  };
}

async function stageForArm(db: PrismaClient, schoolId: string, classArmId: string | null): Promise<string | null> {
  if (!classArmId) return null;
  const arm = await db.classArm.findFirst({
    where: { id: classArmId, schoolId },
    select: { classLevel: { select: { stage: true } } },
  });
  return arm?.classLevel.stage ?? null;
}

async function stageForEnrollment(
  db: PrismaClient,
  schoolId: string,
  studentId: string,
  termId?: string,
): Promise<string | null> {
  const enrollment = await db.enrollment.findFirst({
    where: { schoolId, studentId, ...(termId ? { termId } : {}) },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    select: { classArm: { select: { classLevel: { select: { stage: true } } } } },
  });
  return enrollment?.classArm.classLevel.stage ?? null;
}

async function route(
  db: PrismaClient,
  schoolId: string,
  section: SettlementSection | null,
): Promise<RoutedSettlement> {
  const school = await db.school.findUniqueOrThrow({
    where: { id: schoolId },
    select: SCHOOL_SELECT,
  });
  if (!section) return fromSchool(school, null);
  const row = await db.schoolSettlementAccount.findUnique({
    where: { schoolId_section: { schoolId, section } },
  });
  if (!row) return fromSchool(school, section);
  return {
    section,
    source: "SECTION",
    transfer: {
      // The platform kill switch still applies; the school-level opt-in
      // toggles do not — the section row carries its own show-to-parents flag.
      featureSwitches: school.featureSwitches,
      directBankTransferEnabled: row.bankDetailsEnabled,
      bankDetailsEnabled: row.bankDetailsEnabled,
      bankName: row.bankName,
      bankAccountName: row.bankAccountName,
      bankAccountNumber: row.bankAccountNumber,
    },
    paystack: {
      enabled: row.paystackPaymentsEnabled,
      subaccountCode: row.paystackSubaccountCode,
      splitCode: row.paystackSplitCode,
    },
  };
}

/** Routing for one invoice (the common case: every fee checkout). */
export async function settlementForInvoice(
  db: PrismaClient,
  schoolId: string,
  invoiceId: string,
): Promise<RoutedSettlement> {
  const invoice = await db.invoice.findFirst({
    where: { id: invoiceId, schoolId },
    select: { studentId: true, termId: true, classArmId: true },
  });
  if (!invoice) return route(db, schoolId, null);
  const stage =
    (await stageForArm(db, schoolId, invoice.classArmId)) ??
    (await stageForEnrollment(db, schoolId, invoice.studentId, invoice.termId)) ??
    (await stageForEnrollment(db, schoolId, invoice.studentId));
  return route(db, schoolId, settlementSectionForStage(stage));
}

/** Routing for a student with no invoice in hand (wallet top-up, collection). */
export async function settlementForStudent(
  db: PrismaClient,
  schoolId: string,
  studentId: string,
): Promise<RoutedSettlement> {
  const stage = await stageForEnrollment(db, schoolId, studentId);
  return route(db, schoolId, settlementSectionForStage(stage));
}

/**
 * Reminder/issuance gate: does this school have ANY checkout method?
 * School-level, or any configured section with a usable method. (The
 * per-invoice surfaces above still fail closed for an incomplete section;
 * this only decides whether a reminder may carry a pay link at all, and the
 * link itself resolves per invoice when opened.)
 */
export async function schoolHasAnyCheckoutMethod(
  db: PrismaClient,
  schoolId: string,
): Promise<boolean> {
  const school = await db.school.findUnique({
    where: { id: schoolId },
    select: { ...SCHOOL_SELECT, status: true, suspendedAt: true, deletionStartedAt: true },
  });
  if (!school || school.status !== "ACTIVE" || school.suspendedAt || school.deletionStartedAt) {
    return false;
  }
  const disabled = parseDisabledFeatures(process.env.FEATURES_DISABLED);
  const transferAllowed = !(disabled.all || disabled.keys.has("direct-bank-transfer"));
  const paystackConfigured = !!process.env.PAYSTACK_SECRET_KEY?.trim();
  const usable = (r: {
    paystackEnabled: boolean;
    subaccount: string | null;
    transferOptedIn: boolean;
    destination: ReturnType<typeof completeDestination>;
  }) =>
    (paystackConfigured && r.paystackEnabled && !!r.subaccount) ||
    (transferAllowed && r.transferOptedIn && !!r.destination);

  if (
    usable({
      paystackEnabled: school.paystackPaymentsEnabled,
      subaccount: school.paystackSubaccountCode,
      transferOptedIn: school.directBankTransferEnabled || school.bankDetailsEnabled,
      destination: completeDestination(school),
    })
  ) {
    return true;
  }
  const sections = await db.schoolSettlementAccount.findMany({ where: { schoolId } });
  return sections.some((row) =>
    usable({
      paystackEnabled: row.paystackPaymentsEnabled,
      subaccount: row.paystackSubaccountCode,
      transferOptedIn: row.bankDetailsEnabled,
      destination: completeDestination(row),
    }),
  );
}
