# Module: Student health records (#630)

## Purpose

A structured health record per student — allergies, conditions, medication,
blood group, emergency contact, doctor/clinic and doctor's notes, emergency
notes, and guardian consent state — captured at admission and kept in one
tenant-scoped place. Built on the existing `health_profiles` table (Phase 9
CP3); #630 adds admission capture, the missing fields, and tightens access.

## Access decision (Voclain, #630)

Owner, admin and health officer **only**. Not class teachers, deputies
(vice principal / assistant head), guidance counsellor or principal — unless
that person also holds owner/admin/health_officer. Not guardians or the
parent portal, not students.

This supersedes the earlier CP3 teacher-note and guardian-portal reads:
those routes and UI are removed in this PR, the migration strips every
health permission from every other role (including custom roles), and
`health.write` is the write permission (`health.read` reads;
`health.manage`/`sickbay.manage` remain granted to the same three roles for
compatibility). The API gates twice: permission guard on the controller and
a role check in the service, so a custom role granted `health.read` still
cannot read a record. Sickbay sent-home guardian notifications (SMS/push,
no health detail) are unchanged.

## Data model

`health_profiles` (one per student, `school_id` tenant column, RLS forced,
`app_user` grants — from `20261022120000_health_profiles`). Migration
`20270315120000_student_health_admission` adds
`emergency_contact_name/phone/relationship`, `doctor_notes`,
`consent_status` (`NOT_ASKED|GIVEN|DECLINED`, CHECK),
`consent_recorded_at/by`, length checks, and the permission strip/grant.
No new table, no SECURITY DEFINER function.

## API

- `GET /health/students` (`health.read`) — names/flags only, audited (count).
- `GET /health/students/:id` (`health.read`) — whole record, audited.
- `PUT /health/students/:id` (`health.write`) — partial update incl.
  consent state; consent change stamps recorded-at/by.
- Vaccinations + documents as before, writes now `health.write`.
- Admission: `POST /students` and `POST /students/bulk` accept optional
  per-student `guardian` (created or matched by phone+name within the
  school, linked primary) and `health` sections, in the same transaction
  as the student. Admission is never blocked by either section.

## Audit and NDPR

Every health read and write writes an audit row with ids, counts and field
**names** only — never health values, guardian contact details or vaccine
names. Health data is excluded from AI, parent portal, exports, report
cards, search and analytics (verified by code search: `healthProfile` is
referenced only by the health module, admission capture, and the assistant
conformance spec that asserts exclusion).

## UI

- Student profile Health tab: rendered only for owner/admin/health_officer
  with `health.read`; plain-language labels and consent select.
- Single admission form: optional Guardian and Health sections.
- Bulk grid: optional guardian name/phone, allergies and emergency phone
  columns; the full record is completed on the Health tab.
- Teacher and parent-portal health UI render nothing (stubs; snapshot
  pushes cannot delete files — drop imports in a cleanup).

## Acceptance

- [x] Structured health section with consent state, authorised staff only.
- [x] Guardian capture/link during admission (single + bulk).
- [x] Permission tests per role; tenant-isolation test; audit-no-values test.
- [ ] CI green on the exact head; maintainer review before merge (migration
      is production on merge — there is no staging environment).

## Deferred

- Guided/server intake and CSV import guardian/health capture.
- Deleting the stubbed teacher/portal components and unused portal DTOs.
- Class-list health flags (deliberately not shown to teachers under the
  #630 access decision).
