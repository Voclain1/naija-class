// Auto-enrolment term resolution (2026-12-30).
//
// Adding a student WITH a class must put them in that class — the separate
// "Put students in classes" step is where new schools died: roster students
// made every class, register and invoice run look empty. So when a caller
// names a class but no term, the enrolment goes into the school's CURRENT
// term. An explicit term is still honoured (next-term admissions, backfill),
// and naming no class at all still creates a roster-only student for a
// school mid-admission.
//
// Tenant-scoped explicitly (schoolId in every where) on top of RLS, like
// the rest of the academic helpers. Returns null when there is nothing to
// enrol into — no such term, or no current term set — and each caller
// decides how loudly to say so. Callers must NOT fall back to creating a
// roster-only student when a class was named: that silent state is the bug.

// Structural minimum so both a tenant PrismaClient and a transaction
// client satisfy it without casts at call sites (same pattern as
// default-arm.ts).
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type TermDb = { term: any };

export async function resolveEnrollmentTerm(
  db: TermDb,
  schoolId: string,
  termId?: string,
): Promise<{ id: string; academicYearId: string } | null> {
  if (termId) {
    return db.term.findFirst({
      where: { id: termId, schoolId },
      select: { id: true, academicYearId: true },
    });
  }
  return db.term.findFirst({
    where: { schoolId, isCurrent: true },
    select: { id: true, academicYearId: true },
  });
}

export const NO_CURRENT_TERM_MESSAGE =
  "No current term is set, so this student cannot be put in a class yet. " +
  "Set the current term under Settings → Academic, then try again — or add " +
  "the student without a class and place them later.";
