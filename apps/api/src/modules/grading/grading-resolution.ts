import { withTenant } from "@school-kit/db";
import { ValidationError } from "@school-kit/types";

// Which grading revision applies, and the one guard every score write goes
// through (Academic & Results Flexibility 2.0, docs/modules/academic-flexibility.md).
//
// A "cell" is (term, class level, subject). Every cell resolves to exactly one
// revision. Candidates, with their specificity (higher wins):
//   subject 8 > class level 4 > term 2 > academic session 1 > school default 0
// A candidate matches a cell when each part it names equals the cell's; a part it
// leaves out matches anything. Specificity is a sum of distinct powers of two, so
// two different scopes never tie, and two active rows of the same scope cannot
// exist (unique index). The term pin (terms.grading_revision_id) is the term-only
// candidate. This file is the one place the order lives; no caller learns it.
//
// Plain functions, not a Nest provider, so AssessmentService, ReportCardService
// and ExamPapersService can import it without a module cycle.

export type TenantDb = Parameters<Parameters<typeof withTenant>[1]>[0];

export type RevisionSource = "SCHOOL_DEFAULT" | "TERM_PIN" | "OVERRIDE";

export interface ResolvedRevision {
  revisionId: string;
  from: "TERM_PIN" | "SCHOOL_DEFAULT" | "OVERRIDE";
  overrideId: string | null;
}

export interface CellScope {
  termId: string;
  classLevelId?: string | null;
  subjectId?: string | null;
}

export const SPECIFICITY = { year: 1, term: 2, classLevel: 4, subject: 8 } as const;

export interface OverrideRow {
  id: string;
  academicYearId: string | null;
  termId: string | null;
  classLevelId: string | null;
  subjectId: string | null;
  revisionId: string;
}

export interface ResolutionContext {
  defaultRevisionId: string;
  terms: Map<string, { academicYearId: string; pin: string | null }>;
  overrides: OverrideRow[];
}

export function overrideSpecificity(o: Pick<OverrideRow, "academicYearId" | "termId" | "classLevelId" | "subjectId">): number {
  return (o.academicYearId ? SPECIFICITY.year : 0) + (o.termId ? SPECIFICITY.term : 0) + (o.classLevelId ? SPECIFICITY.classLevel : 0) + (o.subjectId ? SPECIFICITY.subject : 0);
}

/** Loads what resolution needs once, for callers that resolve many cells. */
export async function loadResolutionContext(db: TenantDb): Promise<ResolutionContext> {
  const scheme = await db.gradingScheme.findFirst({ select: { currentRevisionId: true } });
  if (!scheme) throw new ValidationError("This school has no grading scheme.");
  const [terms, overrides] = await Promise.all([
    db.term.findMany({ select: { id: true, academicYearId: true, gradingRevisionId: true } }),
    db.gradingOverride.findMany({ where: { active: true }, select: { id: true, academicYearId: true, termId: true, classLevelId: true, subjectId: true, revisionId: true } }),
  ]);
  return { defaultRevisionId: scheme.currentRevisionId, terms: new Map(terms.map((t) => [t.id, { academicYearId: t.academicYearId, pin: t.gradingRevisionId }])), overrides };
}

/** Pure: which revision a cell uses under a loaded context. */
export function resolveCellIn(ctx: ResolutionContext, cell: CellScope): ResolvedRevision {
  const term = ctx.terms.get(cell.termId);
  let best: { score: number; revisionId: string; from: ResolvedRevision["from"]; overrideId: string | null } = { score: -1, revisionId: ctx.defaultRevisionId, from: "SCHOOL_DEFAULT", overrideId: null };
  if (term?.pin) best = { score: SPECIFICITY.term, revisionId: term.pin, from: "TERM_PIN", overrideId: null };
  for (const o of ctx.overrides) {
    if (o.academicYearId && o.academicYearId !== term?.academicYearId) continue;
    if (o.termId && o.termId !== cell.termId) continue;
    if (o.classLevelId && o.classLevelId !== (cell.classLevelId ?? null)) continue;
    if (o.subjectId && o.subjectId !== (cell.subjectId ?? null)) continue;
    const score = overrideSpecificity(o);
    if (score > best.score) best = { score, revisionId: o.revisionId, from: "OVERRIDE", overrideId: o.id };
  }
  return { revisionId: best.revisionId, from: best.from, overrideId: best.overrideId };
}

export async function resolveRevisionForCell(db: TenantDb, cell: CellScope): Promise<ResolvedRevision> {
  return resolveCellIn(await loadResolutionContext(db), cell);
}

/** The revision a whole term uses when no class level or subject is named. */
export async function resolveRevisionForTerm(db: TenantDb, termId: string | null | undefined): Promise<ResolvedRevision> {
  const ctx = await loadResolutionContext(db);
  if (!termId) return { revisionId: ctx.defaultRevisionId, from: "SCHOOL_DEFAULT", overrideId: null };
  return resolveCellIn(ctx, { termId });
}

/** Resolves many cells of one transaction with the context and arm levels loaded once. */
export function createCellResolver(db: TenantDb) {
  let ctx: Promise<ResolutionContext> | null = null;
  const armLevel = new Map<string, Promise<string | null>>();
  return {
    async revisionForArm(termId: string, classArmId: string, subjectId: string): Promise<ResolvedRevision> {
      ctx ??= loadResolutionContext(db);
      if (!armLevel.has(classArmId)) armLevel.set(classArmId, db.classArm.findUnique({ where: { id: classArmId }, select: { classLevelId: true } }).then((a) => a?.classLevelId ?? null));
      return resolveCellIn(await ctx, { termId, classLevelId: await armLevel.get(classArmId)!, subjectId });
    },
  };
}

/** The class levels of the students (or arm) of a term, for resolving per class level. */
export async function classLevelsOf(
  db: TenantDb,
  termId: string,
  who: { classLevelId?: string | null; classArmId?: string | null; studentIds?: readonly string[] },
): Promise<string[]> {
  if (who.classLevelId) return [who.classLevelId];
  const where = who.classArmId ? { termId, classArmId: who.classArmId } : who.studentIds ? { termId, studentId: { in: [...who.studentIds] } } : null;
  if (!where) return [];
  const rows = await db.enrollment.findMany({ where, select: { classArm: { select: { classLevelId: true } } } });
  return [...new Set(rows.map((r) => r.classArm.classLevelId))];
}

// The columns a term's gradebook has. Everything that used to read "every
// component of the school" reads one of these instead.
export interface TermColumn {
  id: string;
  label: string;
  weight: number;
  orderIndex: number;
}

export async function termColumns(db: TenantDb, termId: string | null | undefined, cell?: { classLevelId?: string | null; subjectId?: string | null }): Promise<TermColumn[]> {
  const { revisionId } = termId && cell ? await resolveRevisionForCell(db, { termId, ...cell }) : await resolveRevisionForTerm(db, termId);
  return db.gradingComponent.findMany({
    where: { revisionId },
    select: { id: true, label: true, weight: true, orderIndex: true },
    orderBy: { orderIndex: "asc" },
  });
}

// The columns of one stored revision (immutable once saved), for readers that
// must show a result under the configuration it was issued with.
export async function columnsOfRevision(db: TenantDb, revisionId: string): Promise<TermColumn[]> {
  return db.gradingComponent.findMany({
    where: { revisionId },
    select: { id: true, label: true, weight: true, orderIndex: true },
    orderBy: { orderIndex: "asc" },
  });
}

export async function termColumnIds(db: TenantDb, termId: string | null | undefined, cell?: { classLevelId?: string | null; subjectId?: string | null }): Promise<string[]> {
  return (await termColumns(db, termId, cell)).map((c) => c.id);
}

// A score may only be written against a column of the scheme its term uses.
// This is what stops a stale app (still showing last term's columns) from
// writing marks into a column the term no longer has.
export async function assertComponentsInTermScheme(
  db: TenantDb,
  termId: string,
  componentIds: readonly string[],
  scope?: { subjectId?: string | null; classLevelId?: string | null; classArmId?: string | null; studentIds?: readonly string[] },
): Promise<void> {
  if (componentIds.length === 0) return;
  // Linking a column races a scheme change; serialise with it.
  await lockAcademicConfigSharedForCurrentSchool(db);
  const ctx = await loadResolutionContext(db);
  const levels = scope ? await classLevelsOf(db, termId, scope) : [];
  const revisions = new Set<string>();
  if (levels.length === 0) revisions.add(resolveCellIn(ctx, { termId, subjectId: scope?.subjectId ?? null }).revisionId);
  else for (const classLevelId of levels) revisions.add(resolveCellIn(ctx, { termId, classLevelId, subjectId: scope?.subjectId ?? null }).revisionId);
  const found = await db.gradingComponent.findMany({
    where: { id: { in: [...new Set(componentIds)] }, revisionId: { in: [...revisions] } },
    select: { id: true },
  });
  const ok = new Set(found.map((c) => c.id));
  // With several class levels in one write, a column must fit every one of them.
  const bad = [...new Set(componentIds)].filter((id) => !ok.has(id));
  if (bad.length > 0) {
    throw new ValidationError(
      "COMPONENT_NOT_IN_TERM_SCHEME",
      "That column does not belong to the grading scheme this class and subject use. Reload the gradebook to see the current columns.",
      { issues: bad.map((id) => ({ path: ["componentId"], code: "component_not_in_term_scheme", message: "Column not in this scheme.", componentId: id })) },
    );
  }
}

// ---- grade boundaries ------------------------------------------------------------
// A term's letter-grade bands: its own pinned set, else the school default. A
// stored letter is only meaningful against the set it was computed under.

export interface BoundaryRow {
  letter: string;
  minScore: number;
  maxScore: number;
  remark: string | null;
  orderIndex: number;
}

export async function resolveBoundarySetForTerm(db: TenantDb, termId: string | null | undefined): Promise<{ setId: string; from: "TERM_PIN" | "SCHOOL_DEFAULT" }> {
  if (termId) {
    const term = await db.term.findUnique({ where: { id: termId }, select: { boundarySetId: true } });
    if (term?.boundarySetId) return { setId: term.boundarySetId, from: "TERM_PIN" };
  }
  const scheme = await db.gradingScheme.findFirst({ select: { currentBoundarySetId: true } });
  if (!scheme) throw new ValidationError("This school has no grading scheme.");
  return { setId: scheme.currentBoundarySetId, from: "SCHOOL_DEFAULT" };
}

export async function boundariesOfSet(db: TenantDb, setId: string): Promise<BoundaryRow[]> {
  return db.gradeBoundary.findMany({
    where: { setId },
    select: { letter: true, minScore: true, maxScore: true, remark: true, orderIndex: true },
    orderBy: { orderIndex: "asc" },
  });
}

export async function termBoundaries(db: TenantDb, termId: string | null | undefined): Promise<BoundaryRow[]> {
  const { setId } = await resolveBoundarySetForTerm(db, termId);
  return boundariesOfSet(db, setId);
}

export async function defaultBoundaries(db: TenantDb): Promise<BoundaryRow[]> {
  return termBoundaries(db, null);
}

// One lock per school serialises academic-configuration changes against score
// writes. Score writes take it SHARED (they never block each other); a
// configuration change takes it EXCLUSIVE, so no score can be written between
// the moment a change reads the scores it will move and the moment it commits.
// Transaction-scoped: released at commit or rollback.
export async function lockAcademicConfigShared(db: TenantDb, schoolId: string): Promise<void> {
  await db.$executeRaw`SELECT pg_advisory_xact_lock_shared(hashtextextended(${"academic-config:" + schoolId}, 0))`;
}
// Same lock, keyed from the transaction's own tenant setting, for guards that are
// handed a db handle but not the school id (the key is identical to the one above).
export async function lockAcademicConfigSharedForCurrentSchool(db: TenantDb): Promise<void> {
  await db.$executeRaw`SELECT pg_advisory_xact_lock_shared(hashtextextended('academic-config:' || current_setting('app.current_school_id'), 0))`;
}
export async function lockAcademicConfigExclusive(db: TenantDb, schoolId: string): Promise<void> {
  await db.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${"academic-config:" + schoolId}, 0))`;
}
export async function tryLockAcademicConfigExclusive(db: TenantDb, schoolId: string): Promise<boolean> {
  const rows = await db.$queryRaw<{ ok: boolean }[]>`SELECT pg_try_advisory_xact_lock(hashtextextended(${"academic-config:" + schoolId}, 0)) AS ok`;
  return rows[0]?.ok === true;
}
