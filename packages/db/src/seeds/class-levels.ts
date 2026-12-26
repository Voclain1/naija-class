// Phase 1 / Slice 2 — default ClassLevel seed.
//
// Every new school created via signupOwner is auto-populated with these 16
// rows inside the same transaction that creates the school. Schools can then
// rename them, deactivate them, or add custom levels.
//
// Early-years mapping (2026-12-26): Creche -> Reception -> KG 1 -> KG 2 ->
// Primary 1. Creche/Reception use the NURSERY stage (its subject list is the
// pre-KG list); KG is its own stage since 2026-11-02. Schools using
// Pre-nursery / Nursery 1 / Nursery 2 names rename Reception / KG 1 / KG 2
// in Settings (and set stage to Nursery if they want Nursery subjects).
// Schools that do not run Creche/Reception deactivate them.
//
// Codes are stable per school and back the unique `(school_id, code)` index.
// They are the upsert key for idempotency: a hypothetical retry of the seed
// inserts no duplicates because `createMany({ skipDuplicates: true })`
// silently ignores conflicts on this constraint.

export interface DefaultClassLevel {
  code: string;
  name: string;
  stage: "NURSERY" | "KG" | "PRIMARY" | "JSS" | "SSS";
  orderIndex: number;
}

export const DEFAULT_CLASS_LEVELS: readonly DefaultClassLevel[] = [
  { code: "creche", name: "Crèche", stage: "NURSERY", orderIndex: 0 },
  { code: "reception", name: "Reception", stage: "NURSERY", orderIndex: 1 },
  { code: "kg1", name: "KG 1", stage: "KG", orderIndex: 2 },
  { code: "kg2", name: "KG 2", stage: "KG", orderIndex: 3 },
  { code: "pri1", name: "Primary 1", stage: "PRIMARY", orderIndex: 4 },
  { code: "pri2", name: "Primary 2", stage: "PRIMARY", orderIndex: 5 },
  { code: "pri3", name: "Primary 3", stage: "PRIMARY", orderIndex: 6 },
  { code: "pri4", name: "Primary 4", stage: "PRIMARY", orderIndex: 7 },
  { code: "pri5", name: "Primary 5", stage: "PRIMARY", orderIndex: 8 },
  { code: "pri6", name: "Primary 6", stage: "PRIMARY", orderIndex: 9 },
  { code: "jss1", name: "JSS 1", stage: "JSS", orderIndex: 10 },
  { code: "jss2", name: "JSS 2", stage: "JSS", orderIndex: 11 },
  { code: "jss3", name: "JSS 3", stage: "JSS", orderIndex: 12 },
  { code: "sss1", name: "SSS 1", stage: "SSS", orderIndex: 13 },
  { code: "sss2", name: "SSS 2", stage: "SSS", orderIndex: 14 },
  { code: "sss3", name: "SSS 3", stage: "SSS", orderIndex: 15 },
] as const;
