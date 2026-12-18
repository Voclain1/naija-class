# 2026-12-19 — Parent portal PR1 (attendance, home summary, persistent nav)

Base: `main` c446cb9f. Branch: `feat/parent-portal-pr1`. Draft only — no
merge, no deploy without maintainer approval.

## Scope claimed

- `apps/portal/**` (parent pages, nav, home summary, attendance page,
  fees copy/due dates, messages/results guidance, settings WhatsApp number).
- Guardian API only: `GET /portal/students/:id/attendance`
  (`portal-students` controller/service) and `phoneOnFile` on
  `GET /portal/messaging/whatsapp-consent`
  (`guardian-messaging-consent` controller/service).
- This journal. No schema/migration, no shared `packages/types` change
  (attendance/consent shapes are local to the API + portal), no staff,
  student-portal, mobile or Smart Attendance files.

## Overlaps checked (open PRs at base)

- #619/#621 Smart Attendance (gate presence): untouched. This PR reads the
  existing class register (`attendanceRecord`) only; gate arrival is not
  shown as classroom attendance, and a missing mark is never shown as absence.
- #623 dashboard identity/report sign-off: no shared files expected.
- #624 dependabot: no shared files.

## What changed

- Attendance: new child attendance page + guardian endpoint (own child only,
  tenant + guardian isolation, date/status only — no staff notes), today
  line on home and child page.
- Home summary: family balance + next due date, per-child balance/today,
  homework due/overdue, unread messages, unread/latest notice, call-school
  button now shows the number.
- Persistent nav: top bar (sm+) and phone bottom bar with unread badges on
  every signed-in parent page; child switcher keeps the current section.
- Fees: plain due dates with overdue/due-today, child balance line, and no
  disabled Pay button / online-payment copy when no payment method exists.
- Messages: compose explains child-first then recipient, attachment and
  reply guidance. Results: empty state explains release timing.
- Settings: WhatsApp section shows the number the school holds (or that
  none is usable), so a parent can spot a wrong number before verifying.

## Tests

- New pure-logic spec `apps/portal/src/lib/parent-home.spec.ts` (family
  balance, due dates, missing-mark wording, homework label, switcher paths).
- CI on the draft PR is the qualification gate (lint/typecheck/unit/e2e).
  Mobile 360–390px visual check still needed before merge.

CI note (head 4e7fa5c): lint + typecheck + frontend tests, build
(web/portal/cbt) and all API test shards green; e2e shards 1/2/4 failed
(shard 4 also failed on the two earlier heads). Failure logs were not
readable through the GitHub connector, so the failing spec(s) still need
identifying from the Actions log before merge. Home secondary links
(School calendar → / School store prices → / Settings →) were restored
after the first e2e failure, as existing specs click those exact texts.
