import { z } from "zod";

// POST /subjects — body schema. Subject is a school-wide catalogue entry;
// admins add e.g. "Mathematics", "Civic Education" once and then link to
// one or more ClassLevels via class_subjects.
//
// `code` is the stable per-school identifier backing the unique
// (school_id, code) index — lowercase letters, digits, hyphens only.
// `category` defaults to CORE because the typical Nigerian subject is
// core; admin can flip later via PATCH.
export const createSubjectSchema = z
  .object({
    name: z.string().trim().min(1).max(60),
    code: z
      .string()
      .trim()
      .min(1)
      .max(20)
      .regex(/^[a-z0-9-]+$/, "Code must be lowercase letters, digits, and hyphens only"),
    category: z.enum(["CORE", "ELECTIVE", "VOCATIONAL"]).optional(),
    stages: z.array(z.enum(["NURSERY", "KG", "PRIMARY", "JSS", "SSS"])).max(5).optional(),
    isActive: z.boolean().optional(),
  })
  .strict();

export type CreateSubjectInput = z.infer<typeof createSubjectSchema>;

// POST /subjects/bulk — guided-setup pruning in one call (#632). The
// Subjects and Subjects-by-class screens used to save a bulk selection as
// one PATCH per subject, fired in parallel: slow on a big school, and a
// failure halfway left the list half-pruned with no way to tell which half.
// One request, one transaction, all or nothing. Only the two fields bulk
// setup changes are accepted; renaming stays on the single-subject PATCH.
export const bulkUpdateSubjectsSchema = z
  .object({
    updates: z
      .array(
        z
          .object({
            id: z.string().uuid(),
            isActive: z.boolean().optional(),
            stages: z.array(z.enum(["NURSERY", "KG", "PRIMARY", "JSS", "SSS"])).max(5).optional(),
          })
          .strict()
          .refine((u) => u.isActive !== undefined || u.stages !== undefined, {
            message: "Each update must change isActive, stages, or both",
          }),
      )
      .min(1)
      .max(200),
  })
  .strict()
  .refine((body) => new Set(body.updates.map((u) => u.id)).size === body.updates.length, {
    message: "Each subject may appear only once",
  });

export type BulkUpdateSubjectsInput = z.infer<typeof bulkUpdateSubjectsSchema>;
