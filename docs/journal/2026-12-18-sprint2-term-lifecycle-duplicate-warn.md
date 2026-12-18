# Sprint 2 — term lifecycle guidance (#627) + duplicate student warn (#629)

- Branch: `fix/sprint2-term-lifecycle-duplicate-warn`, base main `8835d20c` (post-#635).
- No migration, no schema/lockfile/app.module/nav changes. No auto-promotion, no silent current-term flip.
- Shared-file claims: dashboard page (overlap #623, single additive banner block), attendance-shared.util.ts (overlap #619, additive coded errors, same signature/messages). Coordinate/rebase at merge time.
- #627: term-health ending-soon + actionable signals, dashboard termLifecycle banner + selected-term scoping for invoiced/attendance, promote deep-link/defaults, coded attendance date errors in both register editors, term date-edit overlap validation + impact confirmation.
- #629: shared possible-duplicates matcher (intake reuses), single/bulk warn-confirm 409s, UI candidate panels with link to existing, audit counts only. Merge path deferred.
- Deferred: student merge, fuzzy name tier, term creation overlap validation, subject-attendance impact count, mobile surfaces.
