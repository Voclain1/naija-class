import { Injectable, Optional } from "@nestjs/common";

import { Prisma, withTenant } from "@school-kit/db";
import {
  NotFoundError,
  ValidationError,
  findWeightSumError,
  type CreateGradingComponentInput,
  type GradeBoundaryDto,
  type GradingComponentDto,
  type GradingRevisionDto,
  type GradingSchemeDto,
  type ReplaceGradeBoundariesInput,
  type ReplaceGradingComponentsInput,
  type UpdateGradeBoundaryInput,
  type UpdateGradingComponentInput,
  type UpdateGradingSchemeInput,
} from "@school-kit/types";

import type { AuthContext } from "../../common/auth/auth-context";
import { assertUserActiveAndHasOneOf } from "../../common/auth/role-check";
import { AcademicChangesService } from "../academic-changes/academic-changes.service";
import { resolveRevisionForCell, resolveRevisionForTerm } from "./grading-resolution";

interface RequestContext {
  ipAddress: string | null;
  userAgent: string | null;
}

// AUDIT ACTION NAMING — singular resource, dotted verb (Phase 0 convention).
// Bulk replaces write ONE row with a count in metadata, not one-per-row.
const AUDIT = {
  schemeUpdate: "grading-scheme.update",
  componentCreate: "grading-component.create",
  componentUpdate: "grading-component.update",
  componentDelete: "grading-component.delete",
  boundaryUpdate: "grade-boundary.update",
} as const;

// A tenant-scoped Prisma handle (the `db` passed into withTenant's callback).
type TenantDb = Parameters<Parameters<typeof withTenant>[1]>[0];

/**
 * Grading-scheme authority (Sprint 3 defaults, Voclain 2026-12-18): the
 * Exam Officer, Principal and Head Teacher may CHANGE the grading scheme
 * (components, weights, grade boundaries, per-cell overrides) alongside
 * owner/admin. The HOD / Level Coordinator reviews and flags results but
 * can never change the scheme, and neither can a deputy (Vice Principal /
 * Assistant Head Teacher) — deputies and the HOD hold read-only scheme
 * access. A person who ALSO holds owner/admin acts through that role.
 * The academic-changes pipeline mirrors the write list for grading kinds
 * (GRADING_CHANGE_WRITE_ROLES there); grading-roles.spec.ts asserts the
 * two lists stay identical. Defined in this file so the two-gate
 * conformance spec can resolve the role lists statically.
 */
export const GRADING_SCHEME_WRITE_ROLES = [
  "owner", "admin", "principal", "head_teacher", "exam_officer",
] as const;

export const GRADING_SCHEME_READ_ROLES = [
  "owner", "admin", "teacher", "principal", "head_teacher",
  "vice_principal", "assistant_head_teacher", "hod_coordinator", "exam_officer",
] as const;

@Injectable()
export class GradingService {
  // Optional so read-only callers that build the service by hand (the assistant's
  // settings tools) need no wiring; the write path below requires it.
  constructor(@Optional() private readonly academicChanges?: AcademicChangesService) {}

  // =========================================================================
  // Scheme
  // =========================================================================

  // READS are open to teachers too (Phase 2 / Slice 3): the gradebook grid needs
  // the scheme's components (column labels + weights) to render and validate
  // score entry. Scheme/component/boundary config is non-sensitive school setup,
  // not student PII. Sprint 3 defaults (Voclain, 2026-12-18): Principal, Head
  // Teacher, deputies, HOD and Exam Officer also READ the scheme (the HOD
  // reviews/flags results against it; deputies approve reports against it);
  // MUTATIONS below are owner/admin/Principal/Head/Exam Officer only — the
  // HOD and deputies can never change the grading scheme.
  // `termId` resolves the scheme THAT TERM uses (a term can be kept on an earlier
  // scheme when the school changes its grading); without it, the school default
  // is returned, which is what a new term will use.
  async getScheme(authCtx: AuthContext, termId?: string, cell?: { classLevelId?: string | null; subjectId?: string | null }): Promise<GradingSchemeDto> {
    await assertUserActiveAndHasOneOf(authCtx, GRADING_SCHEME_READ_ROLES);
    return withTenant(authCtx.schoolId, async (db) => {
      const scheme = await db.gradingScheme.findFirst({ select: { id: true, name: true, isActive: true, createdAt: true, updatedAt: true, currentRevisionId: true } });
      if (!scheme) throw new NotFoundError("Grading scheme not found.");
      const resolved = termId && cell && (cell.classLevelId || cell.subjectId) ? await resolveRevisionForCell(db, { termId, ...cell }) : await resolveRevisionForTerm(db, termId);
      const revision = await db.gradingSchemeRevision.findUniqueOrThrow({
        where: { id: resolved.revisionId },
        select: { id: true, version: true, summary: true, createdAt: true },
      });
      const components = await db.gradingComponent.findMany({
        where: { revisionId: revision.id },
        select: COMPONENT_SELECT,
        orderBy: { orderIndex: "asc" },
      });
      return {
        id: scheme.id,
        name: scheme.name,
        isActive: scheme.isActive,
        components: components.map(toComponentDto),
        revision: { id: revision.id, version: revision.version, summary: revision.summary, createdAt: revision.createdAt, isCurrent: revision.id === scheme.currentRevisionId },
        ...(termId ? { resolvedForTermId: termId } : {}),
        resolvedFrom: resolved.from,
        ...(cell?.classLevelId ? { resolvedForClassLevelId: cell.classLevelId } : {}),
        ...(cell?.subjectId ? { resolvedForSubjectId: cell.subjectId } : {}),
        ...(resolved.overrideId ? { overrideId: resolved.overrideId } : {}),
        createdAt: scheme.createdAt,
        updatedAt: scheme.updatedAt,
      };
    });
  }

  // The scheme change history: every revision the school has had, newest first.
  async listRevisions(authCtx: AuthContext): Promise<GradingRevisionDto[]> {
    await assertUserActiveAndHasOneOf(authCtx, GRADING_SCHEME_READ_ROLES);
    return withTenant(authCtx.schoolId, async (db) => {
      const scheme = await db.gradingScheme.findFirst({ select: { currentRevisionId: true } });
      const rows = await db.gradingSchemeRevision.findMany({ orderBy: { version: "desc" }, select: { id: true, version: true, summary: true, createdAt: true } });
      return rows.map((r) => ({ ...r, isCurrent: r.id === scheme?.currentRevisionId }));
    });
  }

  async updateScheme(
    authCtx: AuthContext,
    input: UpdateGradingSchemeInput,
    reqCtx: RequestContext,
  ): Promise<GradingSchemeDto> {
    await assertUserActiveAndHasOneOf(authCtx, GRADING_SCHEME_WRITE_ROLES);
    return withTenant(authCtx.schoolId, async (db) => {
      const scheme = await db.gradingScheme.findFirst({ select: { id: true } });
      if (!scheme) throw new NotFoundError("Grading scheme not found.");

      const data: Prisma.GradingSchemeUpdateInput = {};
      if (input.name !== undefined) data.name = input.name;
      if (input.isActive !== undefined) data.isActive = input.isActive;

      await db.gradingScheme.update({ where: { id: scheme.id }, data });

      await this.writeAudit(db, authCtx, reqCtx, AUDIT.schemeUpdate, "grading_scheme", scheme.id, {
        changed: Object.keys(data),
      });

    }).then(() => this.getScheme(authCtx));
  }

  // =========================================================================
  // Components
  // =========================================================================

  async listComponents(authCtx: AuthContext): Promise<GradingComponentDto[]> {
    await assertUserActiveAndHasOneOf(authCtx, GRADING_SCHEME_READ_ROLES);
    return withTenant(authCtx.schoolId, async (db) => {
      const { revisionId } = await resolveRevisionForTerm(db, undefined);
      const rows = await db.gradingComponent.findMany({
        where: { revisionId },
        select: COMPONENT_SELECT,
        orderBy: { orderIndex: "asc" },
      });
      return rows.map(toComponentDto);
    });
  }

  // Single-column edits are kept for existing clients. Each one builds the
  // WHOLE resulting column set and applies it as a grading change, so the same
  // rules hold: the marks must total 100 (checked first, exactly as before), a
  // changed column never has its history rewritten, and a school whose scores
  // would be affected gets 409 ACADEMIC_CHANGE_REQUIRES_REVIEW instead of a
  // silent edit.
  async createComponent(authCtx: AuthContext, input: CreateGradingComponentInput, reqCtx: RequestContext): Promise<GradingComponentDto> {
    await assertUserActiveAndHasOneOf(authCtx, GRADING_SCHEME_WRITE_ROLES);
    const scheme = await this.editSet(authCtx, reqCtx, (current) => [
      ...current,
      { continuesComponentId: undefined, id: "", key: input.key, label: input.label, weight: input.weight, orderIndex: input.orderIndex },
    ]);
    const created = scheme.components.find((c) => c.label === input.label);
    if (!created) throw new NotFoundError("Grading component not found.");
    return created;
  }

  async updateComponent(authCtx: AuthContext, id: string, input: UpdateGradingComponentInput, reqCtx: RequestContext): Promise<GradingComponentDto> {
    await assertUserActiveAndHasOneOf(authCtx, GRADING_SCHEME_WRITE_ROLES);
    const scheme = await this.editSet(authCtx, reqCtx, (current) => {
      if (!current.some((c) => c.id === id)) throw new NotFoundError("Grading component not found.");
      return current.map((c) =>
        c.id === id
          ? { ...c, label: input.label ?? c.label, weight: input.weight ?? c.weight, orderIndex: input.orderIndex ?? c.orderIndex }
          : c,
      );
    });
    const updated = scheme.components.find((c) => c.sourceComponentId === id || c.id === id);
    if (!updated) throw new NotFoundError("Grading component not found.");
    return updated;
  }

  async deleteComponent(authCtx: AuthContext, id: string, reqCtx: RequestContext): Promise<void> {
    await assertUserActiveAndHasOneOf(authCtx, GRADING_SCHEME_WRITE_ROLES);
    await this.editSet(authCtx, reqCtx, (current) => {
      if (!current.some((c) => c.id === id)) throw new NotFoundError("Grading component not found.");
      return current.filter((c) => c.id !== id);
    });
  }

  private async editSet(
    authCtx: AuthContext,
    reqCtx: RequestContext,
    mutate: (current: Array<{ id: string; key: string; label: string; weight: number; orderIndex: number; continuesComponentId: string | undefined }>) => Array<{ id: string; key: string; label: string; weight: number; orderIndex: number; continuesComponentId: string | undefined }>,
  ): Promise<GradingSchemeDto> {
    if (!this.academicChanges) throw new Error("GradingService was built without AcademicChangesService");
    const current = await withTenant(authCtx.schoolId, async (db) => {
      const scheme = await db.gradingScheme.findFirst({ select: { currentRevisionId: true } });
      if (!scheme) throw new NotFoundError("Grading scheme not found.");
      const rows = await db.gradingComponent.findMany({ where: { revisionId: scheme.currentRevisionId }, select: COMPONENT_SELECT, orderBy: { orderIndex: "asc" } });
      return { revisionId: scheme.currentRevisionId, rows };
    });
    const next = mutate(current.rows.map((c) => ({ id: c.id, key: c.key, label: c.label, weight: c.weight, orderIndex: c.orderIndex, continuesComponentId: c.id })));
    const sumError = findWeightSumError(next.map((c) => c.weight));
    if (sumError) {
      throw new ValidationError(sumError, { issues: [{ path: "components", code: "weights_sum", message: sumError }] });
    }
    const ordered = [...next].sort((x, y) => x.orderIndex - y.orderIndex);
    await this.academicChanges.applyRoutine(
      authCtx,
      {
        kind: "GRADING_SCHEME_CHANGE",
        baseRevisionId: current.revisionId,
        components: ordered.map((c) => ({ ...(c.continuesComponentId ? { continuesComponentId: c.continuesComponentId } : {}), label: c.label, weight: c.weight })),
        target: { type: "SCHOOL_DEFAULT" },
        existingScores: { strategy: "PRESERVE", applyToTermIds: [], mappings: [], rounding: "HALF_UP" },
      },
      reqCtx,
    );
    return this.getScheme(authCtx);
  }

  // Bulk replace: the settings page's original save path, kept so existing
  // clients keep working. It never deletes and recreates columns any more: it is
  // translated into a grading change and applied directly ONLY when nothing is
  // at stake (no scores in any term). Otherwise it answers 409
  // ACADEMIC_CHANGE_REQUIRES_REVIEW and the caller uses the reviewed flow, which
  // shows the impact and asks for the right confirmation.
  async replaceComponents(
    authCtx: AuthContext,
    input: ReplaceGradingComponentsInput,
    reqCtx: RequestContext,
  ): Promise<GradingSchemeDto> {
    await assertUserActiveAndHasOneOf(authCtx, GRADING_SCHEME_WRITE_ROLES);
    const current = await withTenant(authCtx.schoolId, async (db) => {
      const scheme = await db.gradingScheme.findFirst({ select: { currentRevisionId: true } });
      if (!scheme) throw new NotFoundError("Grading scheme not found.");
      const comps = await db.gradingComponent.findMany({ where: { revisionId: scheme.currentRevisionId }, select: { id: true, key: true } });
      return { revisionId: scheme.currentRevisionId, byKey: new Map(comps.map((c) => [c.key, c.id])) };
    });
    const ordered = [...input.components].sort((x, y) => x.orderIndex - y.orderIndex);
    if (!this.academicChanges) throw new Error("GradingService was built without AcademicChangesService");
    await this.academicChanges.applyRoutine(
      authCtx,
      {
        kind: "GRADING_SCHEME_CHANGE",
        baseRevisionId: current.revisionId,
        components: ordered.map((c) => ({ ...(current.byKey.get(c.key) ? { continuesComponentId: current.byKey.get(c.key)! } : {}), label: c.label, weight: c.weight })),
        target: { type: "SCHOOL_DEFAULT" },
        existingScores: { strategy: "PRESERVE", applyToTermIds: [], mappings: [], rounding: "HALF_UP" },
      },
      reqCtx,
    );
    return this.getScheme(authCtx);
  }

  // =========================================================================
  // Boundaries
  // =========================================================================

  async listBoundaries(authCtx: AuthContext): Promise<GradeBoundaryDto[]> {
    await assertUserActiveAndHasOneOf(authCtx, GRADING_SCHEME_READ_ROLES);
    return withTenant(authCtx.schoolId, async (db) => {
      const scheme = await db.gradingScheme.findFirst({ select: { currentBoundarySetId: true } });
      const rows = await db.gradeBoundary.findMany({
        where: { setId: scheme?.currentBoundarySetId ?? "none" },
        select: BOUNDARY_SELECT,
        orderBy: { orderIndex: "asc" },
      });
      return rows.map(toBoundaryDto);
    });
  }

  // Bands are versioned, never edited in place: every legacy write below becomes
  // a boundary change that creates the next set. It is applied directly only when
  // nothing is at stake (no graded term to protect); otherwise 409
  // ACADEMIC_CHANGE_REQUIRES_REVIEW and the reviewed flow decides what happens to
  // existing grades.
  private async applyBoundaryDraft(
    authCtx: AuthContext,
    reqCtx: RequestContext,
    build: (current: Array<{ id: string; letter: string; minScore: number; maxScore: number; remark: string | null; orderIndex: number }>) => Array<{ letter: string; minScore: number; maxScore: number; remark?: string | null }>,
  ): Promise<GradeBoundaryDto[]> {
    if (!this.academicChanges) throw new Error("GradingService was built without AcademicChangesService");
    const current = await withTenant(authCtx.schoolId, async (db) => {
      const scheme = await db.gradingScheme.findFirst({ select: { currentBoundarySetId: true } });
      if (!scheme) throw new NotFoundError("Grading scheme not found.");
      const rows = await db.gradeBoundary.findMany({ where: { setId: scheme.currentBoundarySetId }, orderBy: { orderIndex: "asc" }, select: { id: true, letter: true, minScore: true, maxScore: true, remark: true, orderIndex: true } });
      return { setId: scheme.currentBoundarySetId, rows };
    });
    await this.academicChanges.applyRoutine(
      authCtx,
      {
        kind: "GRADE_BOUNDARY_CHANGE",
        baseBoundarySetId: current.setId,
        boundaries: build(current.rows),
        target: { type: "SCHOOL_DEFAULT" },
        existingResults: { strategy: "PRESERVE", applyToTermIds: [] },
      },
      reqCtx,
    );
    return this.listBoundaries(authCtx);
  }

  async updateBoundary(
    authCtx: AuthContext,
    id: string,
    input: UpdateGradeBoundaryInput,
    reqCtx: RequestContext,
  ): Promise<GradeBoundaryDto> {
    await assertUserActiveAndHasOneOf(authCtx, GRADING_SCHEME_WRITE_ROLES);
    let letterAfter = "";
    const list = await this.applyBoundaryDraft(authCtx, reqCtx, (rows) => {
      const target = rows.find((r) => r.id === id);
      if (!target) throw new NotFoundError("Grade boundary not found.");
      letterAfter = input.letter ?? target.letter;
      return rows.map((r) =>
        r.id === id
          ? { letter: input.letter ?? r.letter, minScore: input.minScore ?? r.minScore, maxScore: input.maxScore ?? r.maxScore, remark: input.remark !== undefined ? input.remark : r.remark }
          : { letter: r.letter, minScore: r.minScore, maxScore: r.maxScore, remark: r.remark },
      );
    });
    const out = list.find((b) => b.letter === letterAfter);
    if (!out) throw new NotFoundError("Grade boundary not found.");
    return out;
  }

  async replaceBoundaries(
    authCtx: AuthContext,
    input: ReplaceGradeBoundariesInput,
    reqCtx: RequestContext,
  ): Promise<GradeBoundaryDto[]> {
    await assertUserActiveAndHasOneOf(authCtx, GRADING_SCHEME_WRITE_ROLES);
    return this.applyBoundaryDraft(authCtx, reqCtx, () => input.boundaries.map((b) => ({ letter: b.letter, minScore: b.minScore, maxScore: b.maxScore, remark: b.remark ?? null })));
  }

  // =========================================================================
  // Internals
  // =========================================================================

  private async writeAudit(
    db: TenantDb,
    authCtx: AuthContext,
    reqCtx: RequestContext,
    action: string,
    entityType: string,
    entityId: string,
    metadata: Prisma.InputJsonValue,
  ): Promise<void> {
    await db.auditLog.create({
      data: {
        schoolId: authCtx.schoolId,
        userId: authCtx.userId,
        action,
        entityType,
        entityId,
        ipAddress: reqCtx.ipAddress,
        metadata,
      },
    });
  }
}

// -------------------------------------------------------------------------
// Selects + mappers
// -------------------------------------------------------------------------

const COMPONENT_SELECT = {
  id: true,
  schemeId: true,
  key: true,
  label: true,
  weight: true,
  orderIndex: true,
  revisionId: true,
  sourceComponentId: true,
  createdAt: true,
  updatedAt: true,
} satisfies Prisma.GradingComponentSelect;

const BOUNDARY_SELECT = {
  id: true,
  letter: true,
  minScore: true,
  maxScore: true,
  remark: true,
  orderIndex: true,
  createdAt: true,
  updatedAt: true,
} satisfies Prisma.GradeBoundarySelect;

type ComponentRow = Prisma.GradingComponentGetPayload<{ select: typeof COMPONENT_SELECT }>;
type BoundaryRow = Prisma.GradeBoundaryGetPayload<{ select: typeof BOUNDARY_SELECT }>;

function toComponentDto(row: ComponentRow): GradingComponentDto {
  return {
    id: row.id,
    schemeId: row.schemeId,
    key: row.key,
    label: row.label,
    weight: row.weight,
    orderIndex: row.orderIndex,
    revisionId: row.revisionId,
    sourceComponentId: row.sourceComponentId,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

function toBoundaryDto(row: BoundaryRow): GradeBoundaryDto {
  return {
    id: row.id,
    letter: row.letter,
    minScore: row.minScore,
    maxScore: row.maxScore,
    remark: row.remark,
    orderIndex: row.orderIndex,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

// A duplicate grade letter collides on (school_id, letter): surface a clean ValidationError.