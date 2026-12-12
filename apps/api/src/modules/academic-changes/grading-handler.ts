import { ValidationError, gradingChangeProposalSchema, type GradingChangeProposal } from "@school-kit/types";

import type { AppliedChange, ApplyContext, ChangeHandler, PreparedChange } from "./change-handler";
import { analyseGradingChange, type GradingAnalysis } from "./grading-change.analysis";
import { applyGradingChange } from "./grading-change.apply";
import type { AggregationService } from "../assessment/aggregation.service";
import type { TenantDb } from "../grading/grading-resolution";

export function gradingSchemeHandler(aggregation: AggregationService): ChangeHandler<GradingChangeProposal, GradingAnalysis> {
  return {
    kind: "GRADING_SCHEME_CHANGE",
    parse(raw) {
      const checked = gradingChangeProposalSchema.safeParse(raw);
      if (!checked.success) {
        throw new ValidationError(checked.error.issues[0]?.message ?? "That grading scheme is not valid.", {
          issues: checked.error.issues.map((i) => ({ path: i.path, code: i.code, message: i.message })),
        });
      }
      return checked.data;
    },
    async analyse(db: TenantDb, proposal): Promise<PreparedChange<GradingAnalysis>> {
      const a = await analyseGradingChange(db, proposal);
      return { riskLevel: a.riskLevel, confirmation: a.confirmation, impact: a.impact, fingerprint: a.fingerprint, proposalHash: a.proposalHash, baseRef: a.baseRevisionId, strategy: a.strategy, plan: a };
    },
    async apply(db: TenantDb, ctx: ApplyContext, proposal, prepared): Promise<AppliedChange> {
      const a = prepared.plan;
      const applied = await applyGradingChange(db, { schoolId: ctx.schoolId, actorId: ctx.actorId, operationId: ctx.operationId, proposal, analysis: a, aggregation, retentionDays: ctx.retentionDays });
      return {
        result: applied as unknown as Record<string, unknown>,
        snapshotId: applied.snapshotId,
        auditAction: "academic-change.grading-scheme.execute",
        audit: {
          previousConfiguration: { revisionId: a.baseRevisionId, version: a.baseVersion, summary: a.baseSummary },
          newConfiguration: { revisionId: applied.newRevisionId, version: applied.newVersion, summary: a.newSummary },
          strategy: a.strategy,
          target: proposal.target.type,
          impactSummary: a.impact.counts,
          snapshotId: applied.snapshotId,
        },
      };
    },
  };
}
