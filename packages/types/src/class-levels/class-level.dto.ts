// Phase 1 / Slice 2 — ClassLevel DTO shape returned by the API.
//
// Dates serialize over JSON as strings; the DTO accepts both `Date` and
// `string` for the same reason as AcademicYearDto — test code constructs
// with native Dates, live fetches receive ISO strings.

export type ClassStageDto = "NURSERY" | "KG" | "PRIMARY" | "JSS" | "SSS";

/** Every stage in school order, with the words schools use (2026-11-02: KG is its own stage). */
export const CLASS_STAGES: { value: ClassStageDto; label: string }[] = [
  { value: "NURSERY", label: "Nursery" },
  { value: "KG", label: "KG" },
  { value: "PRIMARY", label: "Primary" },
  { value: "JSS", label: "Junior Secondary (JSS)" },
  { value: "SSS", label: "Senior Secondary (SSS)" },
];

export const CLASS_STAGE_VALUES = ["NURSERY", "KG", "PRIMARY", "JSS", "SSS"] as const;

// School sections (2026-12-30): many Nigerian schools run Nursery/Primary
// and Secondary as two schools under one administrator. A section is a
// view over stages, never a second tenant: same school, same admin,
// classes/students/fees stay distinct because they already hang off
// class levels. "all" is the whole school.
export type SchoolSection = "all" | "nursery-primary" | "secondary";
export const SCHOOL_SECTIONS: { value: SchoolSection; label: string; shortLabel: string }[] = [
  { value: "all", label: "All sections", shortLabel: "All" },
  { value: "nursery-primary", label: "Nursery & Primary", shortLabel: "Nursery/Pry" },
  { value: "secondary", label: "Secondary", shortLabel: "Secondary" },
];
export const SECTION_STAGES: Record<Exclude<SchoolSection, "all">, ClassStageDto[]> = {
  "nursery-primary": ["NURSERY", "KG", "PRIMARY"],
  secondary: ["JSS", "SSS"],
};
export function sectionForStage(stage: ClassStageDto): Exclude<SchoolSection, "all"> {
  return stage === "JSS" || stage === "SSS" ? "secondary" : "nursery-primary";
}
export function stageInSection(stage: ClassStageDto, section: SchoolSection): boolean {
  return section === "all" || SECTION_STAGES[section].includes(stage);
}

export interface ClassLevelDto {
  id: string;
  name: string;
  code: string;
  stage: ClassStageDto;
  orderIndex: number;
  isActive: boolean;
  createdAt: string | Date;
  updatedAt: string | Date;
}
