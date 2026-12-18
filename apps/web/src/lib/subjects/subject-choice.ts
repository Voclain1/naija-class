import type { SubjectDto } from "@school-kit/types";

// Subject choices for guided setup (#632).
//
// Two questions every Nigerian school answers differently, which the seeded
// catalogue used to answer for them by assigning everything everywhere:
//   - Christian Religious Studies, Islamic Religious Studies, or both?
//   - Which Nigerian language(s): Yoruba, Igbo, Hausa?
// These helpers find those subjects in whatever list the school actually
// has (matched on code or name, so a renamed subject still counts) and
// apply a choice to a selection. Nothing is deleted: unchosen subjects are
// simply not selected, and saving deactivates rather than deletes, so a
// school that changes its mind restores them from the same screen.

type SubjectLike = Pick<SubjectDto, "id" | "name" | "code" | "stages" | "isActive">;

function keyOf(subject: SubjectLike): string {
  return `${subject.code} ${subject.name}`.toLowerCase().replace(/[^a-z0-9 ]/g, "");
}

function matches(subject: SubjectLike, codes: string[], names: string[]): boolean {
  const key = keyOf(subject);
  return codes.includes(subject.code.toLowerCase()) || names.some((n) => key.includes(n));
}

export interface EitherOrGroup {
  key: "religion" | "language";
  title: string;
  question: string;
  subjects: SubjectLike[];
}

export function eitherOrGroups(subjects: SubjectLike[]): EitherOrGroup[] {
  const religion = subjects.filter(
    (s) =>
      matches(s, ["crs"], ["christian religious"]) ||
      matches(s, ["irs"], ["islamic religious", "islamic studies"]),
  );
  const language = subjects.filter((s) =>
    matches(s, ["yoruba", "igbo", "hausa"], ["yoruba", "igbo", "hausa"]),
  );
  const groups: EitherOrGroup[] = [];
  if (religion.length > 1) {
    groups.push({
      key: "religion",
      title: "Religious studies",
      question: "Which does your school teach?",
      subjects: religion,
    });
  }
  if (language.length > 1) {
    groups.push({
      key: "language",
      title: "Nigerian language",
      question: "Which language does your school teach? Choose one, or more than one if you teach several.",
      subjects: language,
    });
  }
  return groups;
}

/**
 * Apply an either/or answer: keep exactly `keepIds` from the group selected,
 * unselect the rest of the group, leave every other subject untouched.
 * "Both" is keepIds = all of the group; "neither" is keepIds = [].
 */
export function applyEitherOrChoice(
  selectedIds: readonly string[],
  group: EitherOrGroup,
  keepIds: readonly string[],
): string[] {
  const groupIds = new Set(group.subjects.map((s) => s.id));
  const kept = new Set(keepIds.filter((id) => groupIds.has(id)));
  const next = selectedIds.filter((id) => !groupIds.has(id));
  for (const subject of group.subjects) {
    if (kept.has(subject.id)) next.push(subject.id);
  }
  return next;
}

/**
 * Subjects for one class/stage picker (#632): active subjects tagged with
 * the stage, plus any teacher-assigned subject for that class and the
 * subject already chosen (so editing an existing lesson never loses its
 * subject). Dead-end guard, same as Staff → teaching assignments and the
 * gradebook (#628): if nothing is tagged for the stage, every active
 * subject shows rather than an empty list.
 */
export function subjectsForStage<T extends SubjectLike>(
  subjects: readonly T[],
  stage: string | null | undefined,
  options: { assignedIds?: readonly string[]; keepId?: string | null } = {},
): T[] {
  const active = subjects.filter((s) => s.isActive);
  if (!stage) return [...active].sort(byName);
  const assigned = new Set(options.assignedIds ?? []);
  const tagged = active.filter(
    (s) => s.stages.includes(stage as SubjectDto["stages"][number]) || assigned.has(s.id),
  );
  const result = tagged.length > 0 ? tagged : active;
  const kept =
    options.keepId && !result.some((s) => s.id === options.keepId)
      ? subjects.filter((s) => s.id === options.keepId)
      : [];
  return [...result, ...kept].sort(byName);
}

function byName(a: SubjectLike, b: SubjectLike): number {
  return a.name.localeCompare(b.name);
}

// Near-duplicates in the standard list, rationalised (#632) without a
// migration or merging any school's data: each pair is the same subject
// under the name a different stage uses, and the two never share a stage,
// so no class ever sees both. The Subjects screen says this in plain words
// instead of leaving an owner to guess which one to delete — deleting
// either would remove it from the stage that uses that name.
export const STAGE_NAME_PAIRS: ReadonlyArray<{
  codes: readonly [string, string];
  note: string;
}> = [
  {
    codes: ["basic-science", "basic-science-technology"],
    note: "Basic Science (KG and JSS) and Basic Science and Technology (Primary) are the same subject at different stages. Keep both — each class only sees its own stage's name.",
  },
  {
    codes: ["creative-arts", "cultural-creative-arts"],
    note: "Creative Arts (KG) and Cultural and Creative Arts (Primary and JSS) are the same subject at different stages. Keep both — each class only sees its own stage's name.",
  },
  {
    codes: ["rhymes-songs", "rhymes-poems"],
    note: "Rhymes and Songs (Nursery) and Rhymes and Poems (KG) are the same subject at different stages. Keep both — each class only sees its own stage's name.",
  },
];

export function stageNameNotes(subjects: SubjectLike[]): string[] {
  const codes = new Set(subjects.map((s) => s.code.toLowerCase()));
  return STAGE_NAME_PAIRS.filter((pair) => pair.codes.every((code) => codes.has(code))).map(
    (pair) => pair.note,
  );
}
