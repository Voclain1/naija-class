-- Sprint 3 expansion (Voclain, 2026-12-18): Vice Principal appointment role,
-- and whole-school oversight permissions for Principal / Head Teacher /
-- Vice Principal. Previously principal/head_teacher carried only parent
-- messages, so a Teacher + Principal landed on a teacher dashboard and
-- could not approve report cards. Oversight is read/approve only: no
-- payroll, finance writes, staff-access changes or school settings.
-- Kept IN SYNC with packages/db/src/seeds/system-roles.ts
-- (SCHOOL_OVERSIGHT_PERMISSIONS in packages/types/src/permissions.ts).

INSERT INTO "roles" ("id", "school_id", "key", "name", "description", "is_system", "permissions", "created_at")
SELECT gen_random_uuid()::text, NULL, 'vice_principal', 'Vice Principal',
  'Deputises for the Principal/Head Teacher: whole-school oversight dashboard, attendance/classes/results oversight, report-card approval and release, behaviour decisions, announcements and parent messages. Appointed alongside the person''s own role; no payroll, staff-access changes or school settings.',
  true, '["dashboard.read", "student.read", "guardian.read", "enrollment.read", "class-arm.read", "class-level.read", "subject.read", "class-subject.read", "academic-year.read", "term.read", "attendance.read", "timetable.read", "report-card.read", "report-card.principal-approve", "report-card.release", "report-card.comment", "report-card.comment", "reports.completeness.read", "reports.analytics.read", "insight.read", "behaviour.read", "behaviour.decide", "announcement.read", "announcement.create", "calendar-event.read", "admission.read", "user.read", "messages.read", "messages.reply", "messages.start", "messages.oversee"]'::jsonb, CURRENT_TIMESTAMP
WHERE NOT EXISTS (
  SELECT 1 FROM "roles" WHERE "school_id" IS NULL AND "key" = 'vice_principal' AND "is_system" = true
);

UPDATE "roles"
SET "permissions" = '["dashboard.read", "student.read", "guardian.read", "enrollment.read", "class-arm.read", "class-level.read", "subject.read", "class-subject.read", "academic-year.read", "term.read", "attendance.read", "timetable.read", "report-card.read", "report-card.principal-approve", "report-card.release", "report-card.comment", "report-card.comment", "reports.completeness.read", "reports.analytics.read", "insight.read", "behaviour.read", "behaviour.decide", "announcement.read", "announcement.create", "calendar-event.read", "admission.read", "user.read", "messages.read", "messages.reply", "messages.start", "messages.oversee"]'::jsonb,
    "description" = 'Leads the school: whole-school oversight dashboard, attendance/classes/results oversight, report-card approval and release, behaviour decisions, announcements and parent messages. Appointed alongside the person''s own role; no payroll, staff-access changes or school settings.'
WHERE "school_id" IS NULL AND "is_system" = true AND "key" = 'principal';

UPDATE "roles"
SET "permissions" = '["dashboard.read", "student.read", "guardian.read", "enrollment.read", "class-arm.read", "class-level.read", "subject.read", "class-subject.read", "academic-year.read", "term.read", "attendance.read", "timetable.read", "report-card.read", "report-card.principal-approve", "report-card.release", "report-card.comment", "report-card.comment", "reports.completeness.read", "reports.analytics.read", "insight.read", "behaviour.read", "behaviour.decide", "announcement.read", "announcement.create", "calendar-event.read", "admission.read", "user.read", "messages.read", "messages.reply", "messages.start", "messages.oversee"]'::jsonb,
    "description" = 'Leads nursery/primary: whole-school oversight dashboard, attendance/classes/results oversight, report-card approval and release, behaviour decisions, announcements and parent messages. Appointed alongside the person''s own role; no payroll, staff-access changes or school settings.'
WHERE "school_id" IS NULL AND "is_system" = true AND "key" = 'head_teacher';

UPDATE "roles"
SET "permissions" = '["dashboard.read", "student.read", "guardian.read", "enrollment.read", "class-arm.read", "class-level.read", "subject.read", "class-subject.read", "academic-year.read", "term.read", "attendance.read", "timetable.read", "report-card.read", "report-card.principal-approve", "report-card.release", "report-card.comment", "report-card.comment", "reports.completeness.read", "reports.analytics.read", "insight.read", "behaviour.read", "behaviour.decide", "announcement.read", "announcement.create", "calendar-event.read", "admission.read", "user.read", "messages.read", "messages.reply", "messages.start", "messages.oversee"]'::jsonb
WHERE "school_id" IS NULL AND "is_system" = true AND "key" = 'vice_principal';
