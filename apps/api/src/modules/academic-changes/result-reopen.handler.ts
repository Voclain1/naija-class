import { ConflictError, NotFoundError, ValidationError, resultReopenProposalSchema, type AcademicImpactBlocker, type AcademicImpactCounts, type AcademicImpactPreview, type AcademicImpactWarning, type AcademicRiskLevel, type ConfirmationRequirements, type ResultReopenProposal } from "@school-kit/types";

import type { ApplyContext, ChangeHandler, PreparedChange } from "./change-handler";
import { hashOf } from "./grading-change.rules";
import { archiveCardVersions } from "../report-cards/report-card-revisions";
import type { TenantDb } from "../grading/grading-resolution";

// Reopening an arm's results (or withdrawing a release) as a reviewed academic
// change. The ordinary owner-only Reopen button stays; this is the same
// transition with a preview, a confirmation that matches what is at stake, a
// kept copy of the version that was held, and an audit row. Administrators can
// correct a released result without a developer, and the version families saw is
// never overwritten.

interface CardRow {
  id: string;
  status: string;
  pdfStatus: string;
  revisionNumber: number;
}

export interface ResultReopenPlan {
  termId: string;
  classArmId: string;
  target: "DRAFT" | "PRINCIPAL_APPROVED";
  cards: CardRow[];
  fromStatuses: string[];
  termName: string;
  academicYearName: string;
  unlocks: number;
}

const ARCHIVABLE = ["SUBJECT_REVIEWED", "FORM_REVIEWED", "PRINCIPAL_APPROVED", "RELEASED"] as const;

async function armCounts(db: TenantDb, termId: string, classArmId: string): Promise<AcademicImpactCounts> {
  const cards = await db.reportCard.findMany({ where: { termId, classArmId }, select: { studentId: true, cumulativeAverage: true } });
  const studentIds = cards.map((c) => c.studentId);
  const [scores, summaries] = await Promise.all([
    db.assessmentScore.count({ where: { termId, studentId: { in: studentIds } } }),
    db.assessment.findMany({ where: { termId, classArmId }, select: { classPosition: true, subjectId: true } }),
  ]);
  return {
    terms: 1, termsWithScores: summaries.length > 0 ? 1 : 0, classArms: 1, subjects: new Set(summaries.map((r) => r.subjectId)).size,
    students: cards.length, teachers: 0, assessmentScores: scores, gradebookEntries: summaries.length, examPaperLinks: 0, cbtSittings: 0,
    draftReportCards: 0, reviewedReportCards: 0, approvedReportCards: 0, releasedReportCards: 0,
    rankings: summaries.filter((r) => r.classPosition !== null).length,
    cumulativeResults: cards.filter((c) => c.cumulativeAverage !== null).length, promotionRecords: 0,
  };
}

export async function analyseResultReopen(db: TenantDb, proposal: ResultReopenProposal): Promise<PreparedChange<ResultReopenPlan>> {
  const term = await db.term.findUnique({ where: { id: proposal.termId }, select: { id: true, name: true, academicYear: { select: { label: true } } } });
  if (!term) throw new NotFoundError("Term not found.");
  const arm = await db.classArm.findUnique({ where: { id: proposal.classArmId }, select: { id: true } });
  if (!arm) throw new NotFoundError("Class arm not found.");

  const cards = await db.reportCard.findMany({
    where: { termId: proposal.termId, classArmId: proposal.classArmId },
    select: { id: true, status: true, pdfStatus: true, revisionNumber: true },
    orderBy: { id: "asc" },
  });
  const blockers: AcademicImpactBlocker[] = [];
  if (cards.length === 0) {
    blockers.push({ code: "NO_REPORT_CARDS", message: "This class has no report cards for this term yet.", remedy: "Build the report cards first. There is nothing to reopen." });
  } else {
    if (cards.every((c) => c.status === "DRAFT")) {
      blockers.push({ code: "ALREADY_OPEN", message: "These report cards are already open for editing.", remedy: "Nothing to do. Correct the marks, then rebuild the report cards." });
    }
    if (proposal.target === "PRINCIPAL_APPROVED" && cards.some((c) => c.status !== "RELEASED")) {
      blockers.push({ code: "NOT_RELEASED", message: "Only a released class can be withdrawn from families.", remedy: "Choose to reopen the results fully instead, or release them first." });
    }
    if (cards.some((c) => c.pdfStatus === "GENERATING")) {
      blockers.push({ code: "ARM_RENDER_IN_FLIGHT", message: "The report card PDFs are being produced right now.", remedy: "Wait a minute for the PDFs to finish, then try again." });
    }
  }

  const released = cards.filter((c) => c.status === "RELEASED").length;
  const unlocks = released > 0 ? await db.resultUnlock.count({ where: { termId: proposal.termId } }) : 0;
  const riskLevel: AcademicRiskLevel = released > 0 ? "DANGER_ZONE" : "SIGNIFICANT";
  const confirmation: ConfirmationRequirements =
    riskLevel === "DANGER_ZONE"
      ? { typedPhrase: "REOPEN RESULTS", acknowledgementRequired: true, reasonRequired: true, reauthenticationRequired: true }
      : { typedPhrase: null, acknowledgementRequired: true, reasonRequired: false, reauthenticationRequired: false };

  // Counts are for THIS class arm only, never the whole term.
  const counts = await armCounts(db, proposal.termId, proposal.classArmId);
  const by = (s: string[]) => cards.filter((c) => s.includes(c.status)).length;
  counts.draftReportCards = by(["DRAFT"]);
  counts.reviewedReportCards = by(["SUBJECT_REVIEWED", "FORM_REVIEWED"]);
  counts.approvedReportCards = by(["PRINCIPAL_APPROVED"]);
  counts.releasedReportCards = released;

  const warnings: AcademicImpactWarning[] = [];
  const consequences: string[] = [];
  if (proposal.target === "DRAFT") {
    consequences.push(`${cards.length} report cards go back to draft. Review, approval and release start again.`);
  } else {
    consequences.push(`${released} released report cards are withdrawn from families. The approval stays, so the class can be released again.`);
  }
  if (released > 0) {
    consequences.push("The released versions are kept, with their totals, positions, comments and grades, as the previous version of each card.");
    warnings.push({ code: "FAMILIES_LOSE_ACCESS", message: "Families can no longer open these results until the class is released again." });
    if (unlocks > 0) warnings.push({ code: "UNLOCKS_KEPT", message: "Families who already unlocked these results keep their unlock. They will see the corrected version once it is released." });
  }
  consequences.push("The generated PDFs stay as they are until the class is released again, then they are produced afresh.");

  const impact: AcademicImpactPreview = {
    riskLevel, counts,
    termPlan: [{ termId: term.id, termName: term.name, academicYearName: term.academicYear.label, scoreCount: counts.assessmentScores, handling: "UNCHANGED" }],
    warnings, blockers, consequences, migration: null, strategies: [],
  };

  const proposalHash = hashOf(proposal);
  const fingerprint = hashOf({ proposalHash, cards: cards.map((c) => [c.id, c.status, c.pdfStatus, c.revisionNumber]), unlocks });
  return {
    riskLevel, confirmation, impact, fingerprint, proposalHash,
    baseRef: `${proposal.termId}:${proposal.classArmId}`, strategy: null,
    plan: {
      termId: proposal.termId, classArmId: proposal.classArmId, target: proposal.target, cards,
      fromStatuses: [...new Set(cards.map((c) => c.status))].sort(), termName: term.name, academicYearName: term.academicYear.label, unlocks,
    },
  };
}

export const resultReopenHandler: ChangeHandler<ResultReopenProposal, ResultReopenPlan> = {
  kind: "RESULT_REOPEN",
  parse(raw) {
    const checked = resultReopenProposalSchema.safeParse(raw);
    if (!checked.success) {
      throw new ValidationError(checked.error.issues[0]?.message ?? "That request is not valid.", { issues: checked.error.issues.map((i) => ({ path: i.path, code: i.code, message: i.message })) });
    }
    return checked.data;
  },
  analyse: (db, proposal) => analyseResultReopen(db, proposal),
  async apply(db, ctx: ApplyContext, proposal, prepared) {
    const p = prepared.plan;
    if (prepared.impact.blockers.length > 0) {
      throw new ConflictError("PREVIEW_BLOCKED", prepared.impact.blockers[0]!.message);
    }
    const reason = ctx.reason ?? proposal.note ?? null;
    const { archived, issued } = await archiveCardVersions(db, {
      schoolId: ctx.schoolId, termId: p.termId, classArmId: p.classArmId, actorId: ctx.actorId, reason, operationId: ctx.operationId,
      statuses: p.target === "DRAFT" ? [...ARCHIVABLE] : ["RELEASED"],
    });
    const where = { termId: p.termId, classArmId: p.classArmId, ...(p.target === "DRAFT" ? {} : { status: "RELEASED" as const }) };
    const data =
      p.target === "DRAFT"
        ? { status: "DRAFT" as const, formReviewedAt: null, formReviewedBy: null, principalApprovedAt: null, principalApprovedBy: null, releasedAt: null, accessMode: null }
        : { status: "PRINCIPAL_APPROVED" as const, releasedAt: null, accessMode: null };
    const res = await db.reportCard.updateMany({ where, data });
    return {
      result: { cardsReopened: res.count, versionsKept: archived, issuedVersionsKept: issued, target: p.target },
      snapshotId: null,
      auditAction: "academic-change.result-reopen.execute",
      audit: { termId: p.termId, classArmId: p.classArmId, target: p.target, fromStatuses: p.fromStatuses, cardCount: res.count, versionsKept: archived, issuedVersionsKept: issued },
    };
  },
};
