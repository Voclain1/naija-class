import { z } from "zod";

export const platformAdminSetInternalTestSchema = z.object({ isInternalTestSchool: z.boolean() });
export type PlatformAdminSetInternalTestInput = z.infer<typeof platformAdminSetInternalTestSchema>;
export interface PlatformAdminSetInternalTestResponse {
  schoolId: string;
  isInternalTestSchool: boolean;
}
