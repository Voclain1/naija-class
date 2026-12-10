import type { AcademicImpactPreview, AcademicRiskLevel, ConfirmationRequirements } from "@school-kit/types";

import type { TenantDb } from "../grading/grading-resolution";

// One handler per kind of academic change. The service owns everything the kinds
// share (permissions, locking, tokens, confirmation, idempotency, staleness,
// audit, status, history); a handler owns only what is specific to its kind:
// what the proposal means, what it would do, and how to do it.
//
// A new kind of change (a term reopening, a class reassignment, ...) is a new
// handler. It cannot skip the preview, the confirmation or the audit, because it
// never sees them.

export interface PreparedChange<Plan = unknown> {
  riskLevel: AcademicRiskLevel;
  confirmation: ConfirmationRequirements;
  impact: AcademicImpactPreview;
  /** Hash of everything the change reads or rewrites. Execute re-derives it under the lock. */
  fingerprint: string;
  proposalHash: string;
  /** The configuration version the proposal was built on (stored on the operation). */
  baseRef: string;
  /** Strategy label for history, or null. */
  strategy: string | null;
  plan: Plan;
}

export interface ApplyContext {
  schoolId: string;
  actorId: string;
  operationId: string;
  retentionDays: number | undefined;
  /** The reason the administrator gave when confirming (null when none was required). */
  reason: string | null;
}

export interface AppliedChange {
  result: Record<string, unknown>;
  snapshotId: string | null;
  auditAction: string;
  /** Goes into the audit row beside the common fields. Never personal data. */
  audit: Record<string, unknown>;
}

export interface StageContext {
  schoolId: string;
  operationId: string;
}
export interface StageResult {
  /** Opaque resume point; null when the stage is finished. Stored on the operation. */
  cursor: unknown;
  done: boolean;
  progress: { done: number; total: number };
}

export interface ChangeHandler<Proposal = unknown, Plan = unknown> {
  kind: string;
  /** Validate the raw proposal; throws ValidationError. */
  parse(raw: unknown): Proposal;
  analyse(db: TenantDb, proposal: Proposal): Promise<PreparedChange<Plan>>;
  apply(db: TenantDb, ctx: ApplyContext, proposal: Proposal, prepared: PreparedChange<Plan>): Promise<AppliedChange>;
  /**
   * Optional. Work that can be computed ahead of the commit, for changes too large
   * for one short transaction. Called repeatedly, each call in its own short
   * transaction WITHOUT the school's exclusive lock, until `done`. It may write
   * only to `academic_change_staged_rows` (idempotent upserts keyed by
   * operation, bucket and key) and must never touch live data: nothing a reader
   * can see changes before the commit. `commit` (apply) then reads the staged rows.
   */
  stage?(db: TenantDb, ctx: StageContext, proposal: Proposal, cursor: unknown): Promise<StageResult>;
}
