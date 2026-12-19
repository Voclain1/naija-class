# Teacher QA fixes (2026-12-20)

Live QA with a real teacher account found:

- Behaviour records offered **Withdraw** to every viewer, but the server only
  allows the author or owner/admin — a teacher clicking a colleague's record
  got a refusal. `BehaviourRecordDto` now carries server-computed
  `canWithdraw` (mirroring incidents/discipline); web and mobile only show
  the button when it is true. Server rule unchanged.
- Teacher attendance defaulted to the browser's local date, so a browser
  ahead of Nigeria (QA ran in JST) opened on a future date the server
  refuses. Default/max now use `lagosTodayIso()` — the school day.
  Homework due-date minimum likewise moved from UTC to Lagos.
- Homework/lesson-plan guidance: a form teacher with a class but no subject
  assignment saw empty subject pickers with no explanation. Both pages now
  say subjects are not assigned yet and who to ask; lesson plans also cover
  no classes assigned.
- Staff login copy said "school owner or admin credentials" although
  teachers and all staff sign in there. Now: "Use the email and password
  your school gave you."

No migration. What-changed entry held until merged/deployed + content approval.
