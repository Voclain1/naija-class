import { createHash } from "node:crypto";

import type { ComponentMapping, ScoreRounding } from "@school-kit/types";

// Pure rules for a grading-scheme change. No database, no clock: everything
// here is deterministic and unit-tested directly, so the maths that moves a
// school's marks can be read and checked in one place.

// ---------------------------------------------------------------------------
// Score conversion (integer arithmetic only; scores are whole marks)
// ---------------------------------------------------------------------------

// new = (sum of marks) x targetWeight / (sum of the source columns' marks),
// rounded as the administrator chose. For one source this is the plain
// proportional rule: 15/20 -> 22.5/30 -> 23 (HALF_UP), 22 (FLOOR), 23 (CEIL).
// All three operate on non-negative integers, so integer division is floor.
export function convertScore(params: {
  marks: number;
  sourceMarks: number;
  targetMarks: number;
  rounding: ScoreRounding;
}): number {
  const { marks, sourceMarks, targetMarks, rounding } = params;
  if (sourceMarks < 0 || marks < 0) throw new RangeError("marks and sourceMarks cannot be negative");
  // A zero-mark source column can only hold zero (the score check enforces it), and
  // zero of nothing converts to zero of anything. No division by zero is attempted.
  if (sourceMarks === 0) {
    if (marks !== 0) throw new RangeError("a zero-mark column cannot hold a mark");
    return 0;
  }
  if (marks > sourceMarks) throw new RangeError("marks must be within 0..sourceMarks");
  const numerator = marks * targetMarks;
  switch (rounding) {
    case "FLOOR":
      return Math.floor(numerator / sourceMarks);
    case "CEIL":
      return Math.floor((numerator + sourceMarks - 1) / sourceMarks);
    case "HALF_UP":
    default:
      return Math.floor((2 * numerator + sourceMarks) / (2 * sourceMarks));
  }
}

// ---------------------------------------------------------------------------
// Generated internal keys. Administrators never type or see these.
// ---------------------------------------------------------------------------

export function slugifyLabel(label: string): string {
  const slug = label
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 32);
  return slug.length > 0 ? slug : "column";
}

export function generateComponentKey(label: string, taken: ReadonlySet<string>): string {
  const base = slugifyLabel(label);
  if (!taken.has(base)) return base;
  for (let n = 2; n < 100; n += 1) {
    const candidate = `${base}-${n}`;
    if (!taken.has(candidate)) return candidate;
  }
  return `${base}-${taken.size + 1}`;
}

export function summariseComponents(components: ReadonlyArray<{ label: string; weight: number }>): string {
  return components.map((c) => `${c.label} ${c.weight}`).join(" + ");
}

// ---------------------------------------------------------------------------
// Hashing / fingerprints
// ---------------------------------------------------------------------------

function stable(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stable);
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .filter(([, v]) => v !== undefined)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([k, v]) => [k, stable(v)]),
    );
  }
  return value;
}

export function stableJson(value: unknown): string {
  return JSON.stringify(stable(value));
}

export function sha256Hex(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

export function hashOf(value: unknown): string {
  return sha256Hex(stableJson(value));
}

// ---------------------------------------------------------------------------
// Mapping validation (structure only; the service adds the data checks)
// ---------------------------------------------------------------------------

export interface MappingProblem {
  code: "MAPPING_MISSING" | "MAPPING_AMBIGUOUS" | "MAPPING_INVALID";
  message: string;
}

export function validateMappings(params: {
  mappings: readonly ComponentMapping[];
  /** Old columns that hold scores in the terms being migrated, with display labels. */
  sourceColumns: ReadonlyMap<string, string>;
  targetCount: number;
  targetLabels: readonly string[];
  incompleteMerge: "SKIP" | "TREAT_MISSING_AS_ZERO" | undefined;
}): MappingProblem[] {
  const { mappings, sourceColumns, targetCount, targetLabels, incompleteMerge } = params;
  const problems: MappingProblem[] = [];

  const seen = new Set<string>();
  for (const m of mappings) {
    if (seen.has(m.fromComponentId)) {
      problems.push({
        code: "MAPPING_AMBIGUOUS",
        message: `"${sourceColumns.get(m.fromComponentId) ?? "A column"}" is mapped more than once. Choose one destination for it.`,
      });
    }
    seen.add(m.fromComponentId);
    if (!sourceColumns.has(m.fromComponentId)) {
      problems.push({
        code: "MAPPING_INVALID",
        message: "A mapping refers to a column that has no scores in the selected terms.",
      });
    }
    if (m.method === "ARCHIVE_ONLY") {
      if (m.toComponentIndex !== undefined) {
        problems.push({
          code: "MAPPING_INVALID",
          message: `"${sourceColumns.get(m.fromComponentId) ?? "A column"}" is set to be archived, so it cannot also have a destination.`,
        });
      }
    } else if (m.toComponentIndex === undefined || m.toComponentIndex >= targetCount) {
      problems.push({
        code: "MAPPING_INVALID",
        message: `Choose a destination column for "${sourceColumns.get(m.fromComponentId) ?? "a column"}".`,
      });
    }
  }

  for (const [id, label] of sourceColumns) {
    if (!seen.has(id)) {
      problems.push({
        code: "MAPPING_MISSING",
        message: `Say what should happen to the scores in "${label}": move them to a new column or archive them.`,
      });
    }
  }

  // Several old columns into one new column is a merge. It needs every source
  // to be PROPORTIONAL (a sum of marks over a sum of marks) and an explicit
  // answer for students who lack one of the sources.
  const byTarget = new Map<number, ComponentMapping[]>();
  for (const m of mappings) {
    if (m.toComponentIndex === undefined || m.method === "ARCHIVE_ONLY") continue;
    const list = byTarget.get(m.toComponentIndex) ?? [];
    list.push(m);
    byTarget.set(m.toComponentIndex, list);
  }
  for (const [index, group] of byTarget) {
    if (group.length < 2) continue;
    const label = targetLabels[index] ?? "a new column";
    if (group.some((m) => m.method !== "PROPORTIONAL")) {
      problems.push({
        code: "MAPPING_AMBIGUOUS",
        message: `Several columns feed "${label}". Merging them needs the proportional method for every one of them.`,
      });
    } else if (incompleteMerge === undefined) {
      problems.push({
        code: "MAPPING_AMBIGUOUS",
        message: `Several columns feed "${label}". Choose what to do for a student who is missing one of them: skip that student's merged mark, or count the missing mark as zero.`,
      });
    }
  }
  return problems;
}

// ---------------------------------------------------------------------------
// Migration planning over in-memory rows
// ---------------------------------------------------------------------------

export interface SourceScoreRow {
  id: string;
  studentId: string;
  subjectId: string;
  termId: string;
  componentId: string;
  score: number;
}

export interface SourceColumnInfo {
  id: string;
  label: string;
  weight: number;
  revisionId: string;
}

export interface PlannedScore {
  studentId: string;
  subjectId: string;
  termId: string;
  targetIndex: number;
  score: number;
}

export interface MigrationPlan {
  planned: PlannedScore[];
  /** Cells whose new scores were produced. */
  cellsConverted: number;
  cellsSkippedIncomplete: number;
  cellsOverflowing: number;
  /** Source rows that are archived without a destination (ARCHIVE_ONLY or skipped merges). */
  archivedWithoutDestination: number;
  sample: Array<{ fromLabel: string; toLabel: string; before: number; after: number }>;
}

// termRevision: the revision each migrated term resolves to NOW (its sources).
export function planMigration(params: {
  rows: readonly SourceScoreRow[];
  columns: ReadonlyMap<string, SourceColumnInfo>;
  mappings: readonly ComponentMapping[];
  targetWeights: readonly number[];
  targetLabels: readonly string[];
  rounding: ScoreRounding;
  incompleteMerge: "SKIP" | "TREAT_MISSING_AS_ZERO" | undefined;
  termRevision: ReadonlyMap<string, string>;
}): MigrationPlan {
  const { rows, columns, mappings, targetWeights, targetLabels, rounding, incompleteMerge, termRevision } = params;
  const mappingByFrom = new Map(mappings.map((m) => [m.fromComponentId, m]));

  // The sources expected for each target within a term's revision.
  const expectedSources = (termId: string, targetIndex: number): string[] => {
    const rev = termRevision.get(termId);
    return mappings
      .filter((m) => m.toComponentIndex === targetIndex && m.method !== "ARCHIVE_ONLY")
      .map((m) => m.fromComponentId)
      .filter((id) => columns.get(id)?.revisionId === rev);
  };

  const cells = new Map<string, SourceScoreRow[]>();
  for (const r of rows) {
    const key = `${r.studentId}|${r.subjectId}|${r.termId}`;
    const list = cells.get(key) ?? [];
    list.push(r);
    cells.set(key, list);
  }

  const plan: MigrationPlan = {
    planned: [],
    cellsConverted: 0,
    cellsSkippedIncomplete: 0,
    cellsOverflowing: 0,
    archivedWithoutDestination: 0,
    sample: [],
  };

  for (const cellRows of cells.values()) {
    const first = cellRows[0]!;
    const byTarget = new Map<number, SourceScoreRow[]>();
    for (const r of cellRows) {
      const m = mappingByFrom.get(r.componentId);
      if (!m || m.method === "ARCHIVE_ONLY" || m.toComponentIndex === undefined) {
        plan.archivedWithoutDestination += 1;
        continue;
      }
      const list = byTarget.get(m.toComponentIndex) ?? [];
      list.push(r);
      byTarget.set(m.toComponentIndex, list);
    }

    let produced = 0;
    let overflow = false;
    let skipped = false;
    for (const [targetIndex, group] of byTarget) {
      const targetWeight = targetWeights[targetIndex]!;
      const expected = expectedSources(first.termId, targetIndex);
      const merged = expected.length > 1;
      if (merged && group.length < expected.length && incompleteMerge === "SKIP") {
        plan.archivedWithoutDestination += group.length;
        skipped = true;
        continue;
      }
      const methods = new Set(group.map((r) => mappingByFrom.get(r.componentId)!.method));
      let value: number;
      if (methods.has("DIRECT")) {
        value = group.reduce((s, r) => s + r.score, 0);
        if (value > targetWeight) {
          overflow = true;
          continue;
        }
      } else {
        const marks = group.reduce((s, r) => s + r.score, 0);
        const denominators = merged
          ? expected.reduce((s, id) => s + (columns.get(id)?.weight ?? 0), 0)
          : columns.get(group[0]!.componentId)!.weight;
        value = convertScore({ marks, sourceMarks: denominators, targetMarks: targetWeight, rounding });
      }
      plan.planned.push({ studentId: first.studentId, subjectId: first.subjectId, termId: first.termId, targetIndex, score: value });
      produced += 1;
      if (plan.sample.length < 5) {
        plan.sample.push({
          fromLabel: group.map((r) => columns.get(r.componentId)?.label ?? "").join(" + "),
          toLabel: targetLabels[targetIndex] ?? "",
          before: group.reduce((s, r) => s + r.score, 0),
          after: value,
        });
      }
    }
    if (overflow) plan.cellsOverflowing += 1;
    if (skipped) plan.cellsSkippedIncomplete += 1;
    if (produced > 0) plan.cellsConverted += 1;
  }
  return plan;
}
