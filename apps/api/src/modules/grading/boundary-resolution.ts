import { ValidationError } from "@school-kit/types";

import { boundariesOfSet, resolveCellIn, type BoundaryRow, type CellScope, type ResolutionContext, type TenantDb } from "./grading-resolution";

// Which grade-boundary set (letter grades) a cell uses. The same rule as the
// grading scheme (grading-resolution.ts): the most specific active boundary
// override wins (subject 8 > class level 4 > term 2 > session 1 > school default
// 0); a term alone is the term pin (terms.boundary_set_id). The resolution
// algorithm itself is shared: a boundary context is a ResolutionContext whose
// "revision" ids are boundary-set ids, resolved by the same pure resolveCellIn.

export type BoundaryContext = ResolutionContext;

export async function loadBoundaryContext(db: TenantDb): Promise<BoundaryContext> {
  const scheme = await db.gradingScheme.findFirst({ select: { currentBoundarySetId: true } });
  if (!scheme) throw new ValidationError("This school has no grading scheme.");
  const [terms, overrides] = await Promise.all([
    db.term.findMany({ select: { id: true, academicYearId: true, boundarySetId: true } }),
    db.gradeBoundaryOverride.findMany({ where: { active: true }, select: { id: true, academicYearId: true, termId: true, classLevelId: true, subjectId: true, boundarySetId: true } }),
  ]);
  return {
    defaultRevisionId: scheme.currentBoundarySetId,
    terms: new Map(terms.map((t) => [t.id, { academicYearId: t.academicYearId, pin: t.boundarySetId }])),
    overrides: overrides.map((o) => ({ id: o.id, academicYearId: o.academicYearId, termId: o.termId, classLevelId: o.classLevelId, subjectId: o.subjectId, revisionId: o.boundarySetId })),
  };
}

export interface ResolvedBoundaries {
  setId: string;
  from: "SCHOOL_DEFAULT" | "TERM_PIN" | "OVERRIDE";
  overrideId: string | null;
}

export function resolveBoundaryCellIn(ctx: BoundaryContext, cell: CellScope): ResolvedBoundaries {
  const r = resolveCellIn(ctx, cell);
  return { setId: r.revisionId, from: r.from, overrideId: r.overrideId };
}

export async function boundariesForCell(db: TenantDb, cell: CellScope): Promise<ResolvedBoundaries & { rows: BoundaryRow[] }> {
  const r = resolveBoundaryCellIn(await loadBoundaryContext(db), cell);
  return { ...r, rows: await boundariesOfSet(db, r.setId) };
}

/** Resolves many cells of one transaction with the context and set rows loaded once. */
export function createBoundaryResolver(db: TenantDb) {
  let ctx: Promise<BoundaryContext> | null = null;
  const rows = new Map<string, Promise<BoundaryRow[]>>();
  const armLevel = new Map<string, Promise<string | null>>();
  const forCell = async (cell: CellScope) => {
    ctx ??= loadBoundaryContext(db);
    const r = resolveBoundaryCellIn(await ctx, cell);
    if (!rows.has(r.setId)) rows.set(r.setId, boundariesOfSet(db, r.setId));
    return { ...r, rows: await rows.get(r.setId)! };
  };
  return {
    forCell,
    async forArm(termId: string, classArmId: string, subjectId: string) {
      if (!armLevel.has(classArmId)) armLevel.set(classArmId, db.classArm.findUnique({ where: { id: classArmId }, select: { classLevelId: true } }).then((a) => a?.classLevelId ?? null));
      return forCell({ termId, classLevelId: await armLevel.get(classArmId)!, subjectId });
    },
  };
}
