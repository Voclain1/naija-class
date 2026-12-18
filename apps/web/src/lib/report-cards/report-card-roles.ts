// Who may do what on the report-card board/detail, mirroring the API's
// role gates (report-card-workflow.service.ts) so the web never renders a
// control the server would refuse with 403, and never hides one the
// viewer's duty includes:
//
// - manage (build, render/regenerate PDFs, result PINs): owner/admin.
// - approve + release: owner/admin, Principal, Head Teacher and the
//   deputies (Vice Principal / Assistant Head Teacher).
// - promotion status + principal's note: owner/admin, Principal and Head
//   Teacher ONLY — deputies are gated out server-side, so those controls
//   must not render for them; a deputy approving a final-term arm waits
//   for the Principal/Head to set promotion statuses first.
// - form review: owner/admin, the arm's form teacher, or the HOD / Level
//   Coordinator. A teacher who is not this arm's form teacher is refused,
//   so the board only offers it to a teacher it opened as form teacher.
// - whole-school read (picker/board/detail): the oversight appointments,
//   HOD and Exam Officer read any arm; a plain teacher reads only arms
//   they form-teach (assertCanReadArm).

export interface ReportCardRoleFlags {
  canManage: boolean;
  canApproveRelease: boolean;
  canPrincipalOnly: boolean;
  canFormReview: boolean;
  canReadWholeSchool: boolean;
}

const MANAGE = ["owner", "admin"];
const APPROVER = [...MANAGE, "principal", "head_teacher", "vice_principal", "assistant_head_teacher"];
const PRINCIPAL_ONLY = [...MANAGE, "principal", "head_teacher"];
const WHOLE_SCHOOL_READ = [...APPROVER, "hod_coordinator", "exam_officer"];

export function reportCardRoleFlags(
  roleKeys: readonly string[],
  opts: { openedAsFormTeacher?: boolean } = {},
): ReportCardRoleFlags {
  const has = (keys: readonly string[]) => roleKeys.some((k) => keys.includes(k));
  return {
    canManage: has(MANAGE),
    canApproveRelease: has(APPROVER),
    canPrincipalOnly: has(PRINCIPAL_ONLY),
    canFormReview: has(MANAGE) || roleKeys.includes("hod_coordinator") || opts.openedAsFormTeacher === true,
    canReadWholeSchool: has(WHOLE_SCHOOL_READ),
  };
}
