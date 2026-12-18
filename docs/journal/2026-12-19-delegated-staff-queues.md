# Delegated staff: hide 403 controls, counsellor pass-to UI, reporter naming, role queue homes

Base: main `c446cb9f` (release #30). Draft PR only — no merge, no deploy.
Ownership: `apps/web` staff surfaces + messages API, plus the minimal
discipline DTO/service `passOptions` the counsellor pass-to picker needs
(no staff-list read exists for a counsellor). No migration: 
`message_threads.reported_user_id` and the discipline pass columns already
exist. No portal/mobile changes; the portal report API accepts the new
optional `reportedUserId` and the portal thread DTO carries
`reportablePeople`, so the parent-portal lane can wire its picker without
another API change.

## What changed

1. **Deputy/oversight report-card controls** (`report-card-roles.ts`
   mirrors the API role gates): Principal/Head/deputies now reach the
   picker/board whole-school and see Approve/Release; promotion status
   and the principal's note render only for owner/admin/Principal/Head
   (deputies see a plain "Principal or Head must set…" notice instead of
   a control that 403s); form-review renders only for owner/admin, HOD,
   or the arm's form teacher; form-comment/profile editing is read-only
   for oversight/HOD/Exam readers; AI form-comments and hidden-subjects
   panels render only for manager/form teacher. Build/render/PINs stay
   owner/admin, reopen owner-only.
2. **Counsellor pass-to UI**: discipline DTO gains `passOptions` (live
   Principal/Head/deputy holders + the student's class teacher, only for
   a counsellor viewer on a passable case; submit re-verifies). Web:
   "Pass case on" picker + required reason on the decisions queue and
   student Behaviour tab; passed-to line shown on the case.
3. **Reporter names the reported person**: `flagMessageSchema` gains
   optional `reportedUserId`; staff + portal thread DTOs gain
   `reportablePeople` (staff authors, named recipient, pass targets,
   starter, Principal/Head holders incl. deputies; never the flagger;
   generic office/admin/bursar inboxes not listed). Named person is
   validated against that connected set (stranger/self rejected), then
   the existing sole-overseer guard applies. Unnamed keeps inference.
   Web flag form gains the optional "Who is this about?" picker.
4. **Role queue homes**: HOD/Exam (`/reports`), Counsellor
   (`/behaviour`) and Secretary (`/admissions`) home pages get a
   permission-filtered "your queue" card strip (`role-queue.ts`) linking
   the existing queues in duty order. Owner/admin and plain teachers
   see nothing extra.

## Evidence / limits

- Focused web unit tests: `report-card-roles.spec.ts`,
  `role-queue.spec.ts`, deputy case in `workflow-guidance-copy.spec.ts`.
- API integration tests added (CI runs them; they need Postgres):
  named-reporter ambiguity resolution, stranger/self rejection,
  `reportablePeople` contents, discipline `passOptions` contents and
  non-counsellor emptiness.
- Not done: parent-portal report picker UI (portal lane), mobile
  admissions/timetable, HOD department model — unchanged follow-ups.
