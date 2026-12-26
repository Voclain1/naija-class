# 2026-12-27 — Parent completion (backend)

Base: main `de77ad2`. Branch: `feat/parent-completion-backend`. Draft PR
only — no merge, no deploy, no student import run.

Built: name+class+gender student import (fullName column, DOB optional with
`date_of_birth_unknown`, auto admission via existing numbering policy,
missing guardian graceful), per-student parent claim links (hashed token,
school-id prefix so no new SECURITY DEFINER), portal proposals, owner/admin
approval queue (audited, class admin-only and not proposable), per-class
completeness API. Migration `20270407120000_parent_completion` with FORCE
RLS on both new tables.

Contract for the frontend workstream: `docs/modules/parent-completion.md`
revision 1. `StudentDto`/`PortalStudentDto` DOB is nullable now.

Pending: CI on the PR head; frontend screens + onboarding-guide copy;
maintainer preview and explicit approval before any merge (merge deploys
and runs the migration).
