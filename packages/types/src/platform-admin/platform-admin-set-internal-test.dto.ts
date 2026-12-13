import { z } from "zod";

// Setting OR clearing School.isInternalTestSchool — the operator-controlled
// search-eligibility classification (docs/technical-seo.md). Both
// directions go through this one shape: `true` flags a verified internal
// test/demo/QA tenant out of search, `false` restores a legitimate
// school's search eligibility under its existing slug (no rename).
// `reason` is required either way and is written to the audit log: a
// classification is only ever made after owner verification, and the
// reason is the record of what was verified. Nothing classifies a school
// automatically from its slug or aiDataClassification.
export const platformAdminSetInternalTestSchema = z.object({
  isInternalTestSchool: z.boolean(),
  reason: z.string().trim().min(3).max(500),
});
export type PlatformAdminSetInternalTestInput = z.infer<typeof platformAdminSetInternalTestSchema>;
export interface PlatformAdminSetInternalTestResponse {
  schoolId: string;
  isInternalTestSchool: boolean;
}
