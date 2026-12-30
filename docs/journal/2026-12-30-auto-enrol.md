# 2026-12-30 — A class means enrolled: auto-enrol into the current term

## Problem
"Add students" and "Put students in classes" were separate steps. A student
added or imported with a class could still land roster-only — most sharply
in Smart Import (scan), whose screen never sent a term, so every scanned
class was dropped. Roster students make every class, register and invoice
run look empty, which is where new schools stop.

## Change
Naming a class is now enough, on every creation path:
- Single add + bulk add: `enrollment: { classArmId | classLevelId }` with no
  `termId` enrols into the current term. A level alone resolves to its
  default arm — arms are optional extras, never required.
- CSV/Excel import: mapping the class column enrols into the current term
  unless an explicit target term is picked (labelled "Current term
  (automatic)" on the mapping screen). This reverses student-import-
  enrollment D3's "no silent default" — the default is now labelled where
  the choice is made, and the extra step was the drop-off.
- Smart Import scan + reviewed intake: same rule; the intake preview
  resolves and shows the current term before confirm.
- Explicit term still wins everywhere (next-term admissions, backfill).
- No class named = roster-only student, unchanged (mid-admission schools).
- Class named but NO current term set = loud refusal, student rolled back
  with it. Never a silent roster-only student.
- Idempotent: single-create retry returns the original student + its one
  enrollment; bulk/import duplicates fail on admission number; the
  (school, student, term) unique constraint is the last word.
- Permissions and tenant scoping unchanged: same owner/admin gates, every
  term/class lookup scoped to the school on top of RLS.

## Tests
Student-create spec (arm-only, level-only, bulk, no-current-term rollback,
idempotent retry); import handler spec (no target term auto-enrols, no
current term rejected at mapping); scan spec (class row enrols, classless
row counted not-enrolled); intake spec (class-only preview + confirm).
CI on the draft PR is the gate. Preview only — not merged.
