# 2026-12-19 — Smart Attendance bring-up-to-date (#619/#621)

- Merged current main (`3aeefff9`, finance visibility) into
  `feat/smart-attendance-backend` (#619); no textual conflicts. Draft
  stays draft: no merge to main, deployment, production migration or
  activation. Virgo Fidelis: no real session/scan/save.
- Renumbered the never-applied Smart Attendance migrations after main's
  `20270316120000_finance_visibility_grants` (first pass; superseded below):
  `20270318120000_smart_attendance`,
  `20270319120000_presence_extensions`,
  `20270320120000_classroom_confirmation`; rehearsal spec baseline
  updated (now replays roles/health/finance before presence).
- Presence grants decision: admin read/review/export; Principal/Head
  read+review (no export); deputies read-only. Seed, permission bundles
  and `20270321120000_presence_role_grants` kept in sync;
  staff-authority spec pins the deputy exclusion.
- Invariants unchanged: gate arrival != classroom attendance, missing
  scan != absence, fingerprint postponed. Android device qualification
  still outstanding.
- Integration onto main `68e7bf62` (staff attendance #648 merged first,
  Voclain-approved sequence; #647 held, no deploy): superseding branch
  from current main carries #619 head `a874f057` reconciled — app module,
  staff-authority spec, Prisma schema, system-roles seed, types index and
  permissions union both staff-attendance and presence; migrations
  renumbered +1 day to `20270318120000_smart_attendance`,
  `20270319120000_presence_extensions`,
  `20270320120000_classroom_confirmation` and
  `20270321120000_presence_role_grants` (after
  `20270317120000_staff_attendance`), references updated. (That
  superseding PR #650 proposed closing #619 unmerged, branch preserved;
  see continuation fix below — maintainer decision pending.) No deployment, production migration or
  activation; Virgo Fidelis: no real session/scan/save.
- CI first run on the superseding head: api tests shard 4/6 failed
  (run 50396929075, job 155489448708; aggregate follows it), all other
  shards/e2e/lint/build green. No log/annotation text available through
  the connector; this journal line retriggers CI to distinguish a flake
  from a union regression. Merge only on green.
- Continuation fix: merging main `68e7bf62` into this branch
  (`4798e6cb`) auto-merged two shared files incorrectly — Prisma schema
  lost the `ClassroomConfirmationEvent` closing brace (staff/payment
  models nested inside it) and `permissions.ts` lost the
  `PRESENCE_PERMISSIONS` definition/`ALL_PERMISSIONS` spread that the
  seed imports — so every CI job on #619/#649 failed fast. Restored the
  reconciled shared files (schema, permissions, system-roles seed,
  staff-authority spec, module doc) from the parallel clean
  reconciliation in draft #650 (`2123314a`, same 40-file diff,
  migrations `20270318`–`20270321`, presence grants documented above);
  no new branch or PR created here. Maintainer to pick one backend PR
  (#619 preserved stack vs #650 clean 2-commit superseding) and close
  the other unmerged. Frontend #621 then re-synced from this branch;
  #649 remains qualification-only, do not merge. Drafts stay draft:
  no merge to main, deployment, production migration or activation;
  Virgo Fidelis: no real session/scan/save; Android device
  qualification still outstanding.
