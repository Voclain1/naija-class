import { withTenant } from "@school-kit/db";
import { ValidationError } from "@school-kit/types";

// Which grading revision a term uses, and the one guard every score write goes
// through (Academic & Results Flexibility 2.0, docs/modules/academic-flexibility.md).
//
// Resolution order, most specific first. Stage 1 implements the last two; the
// function is the single place class-level and subject-level overrides will be
// added, so no caller learns the order.
//   (class level / subject: Stage 2)
//   term pin  ->  school default
//
// Plain functions, not a Nest provider, so AssessmentService, ReportCardService
// and ExamPapersService can import it without a module cycle.

export type TenantDb = Parameters<Parameters<typeof withTenant>[1]>[0];

export interface ResolvedRevision {
  revisionId: string;
  from: "TERM_PIN" | "SCHOOL_DEFAULT";
}

export async function resolveRevisionForTerm(db: TenantDb, termId: string | null | undefined): Promise<ResolvedRevision> {
  if (termId) {
    const term = await db.term.findUnique({ where: { id: termId }, select: { gradingRevisionId: true } });
    if (term?.gradingRevisionId) return { revisionId: term.gradingRevisionId, from: "TERM_PIN" };
  }
  const scheme = await db.gradingScheme.findFirst({ select: { currentRevisionId: true } });
  if (!scheme) throw new ValidationError("This school has no grading scheme.");
  return { revisionId: scheme.currentRevisionId, from: "SCHOOL_DEFAULT" };
}

// The columns a term's gradebook has. Everything that used to read "every
// component of the school" reads one of these instead.
export interface TermColumn {
  id: string;
  label: string;
  weight: number;
  orderIndex: number;
}

export async function termColumns(db: TenantDb, termId: string | null | undefined): Promise<TermColumn[]> {
  const { revisionId } = await resolveRevisionForTerm(db, termId);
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

export async function termColumnIds(db: TenantDb, termId: string | null | undefined): Promise<string[]> {
  return (await termColumns(db, termId)).map((c) => c.id);
}

// A score may only be written against a column of the scheme its term uses.
// This is what stops a stale app (still showing last term's columns) from
// writing marks into a column the term no longer has.
export async function assertComponentsInTermScheme(
  db: TenantDb,
  termId: string,
  componentIds: readonly string[],
): Promise<void> {
  if (componentIds.length === 0) return;
  // Linking a column races a scheme change; serialise with it.
  await lockAcademicConfigSharedForCurrentSchool(db);
  const { revisionId } = await resolveRevisionForTerm(db, termId);
  const found = await db.gradingComponent.findMany({
    where: { id: { in: [...new Set(componentIds)] }, revisionId },
    select: { id: true },
  });
  const ok = new Set(found.map((c) => c.id));
  const bad = [...new Set(componentIds)].filter((id) => !ok.has(id));
  if (bad.length > 0) {
    throw new ValidationError(
      "COMPONENT_NOT_IN_TERM_SCHEME",
      "That column does not belong to the grading scheme this term uses. Reload the gradebook to see the term's current columns.",
      { issues: bad.map((id) => ({ path: ["componentId"], code: "component_not_in_term_scheme", message: "Column not in this term's scheme.", componentId: id })) },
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
