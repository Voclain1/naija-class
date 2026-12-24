# HR core (Phase 1)

New HR module for employee records. Phase 1 covers entitlement, departments,
employee profiles, document checklists, onboarding tasks, probation, CSV
import, and an employee detail slideover. Payroll, leave, and performance are
later phases.

## Entitlement (paid / pioneer)

HR is entitled when the school is on a paid plan (`plan !== FREE`, source
`paid`) or when the platform operator switches on the `hr` feature switch for
a free school (source `pioneer`, for pioneer schools). Otherwise the API
returns `HR_NOT_ENTITLED` and the web page shows an upgrade/pioneer message.
`GET /hr/entitlement` returns `{ entitled, plan, source }` without throwing.

## Permissions

`hr.read` for reads, `hr.manage` for writes. Both are in the permission
catalog, so owner and admin receive them; teacher and bursar do not.

## Data

Migration `20270330120000_hr_core` adds `hr_departments`, `hr_employees`,
`hr_employee_documents`, and `hr_onboarding_tasks`, all with RLS tenant
isolation on `school_id`. Employee email and employee number are unique per
school. Documents are metadata/checklist records (type, title, reference,
status, expiry) in Phase 1; file upload is a later phase.

## Behaviour

- New employees get a 6-task onboarding template with weekly due dates and a
  4-item document checklist (contract, ID, certificates, bank details).
- Probation defaults to start date + 90 days. Confirming probation moves
  ONBOARDING/PROBATION employees to ACTIVE; extending requires a later date.
- Import (`POST /hr/employees/import`, max 200 rows) creates departments by
  name, skips duplicate email/employee number rows, and reports per-row
  errors. The web UI parses pasted CSV client-side.
- The employee slideover supports deep links (`/hr?employee=<id>`),
  previous/next through visible rows, Escape and arrow keys.
- Department, employee, document, onboarding, import, and probation actions
  write audit entries (entity type `hr_employee`).

## API

`GET /hr/entitlement`; `GET/POST /hr/departments`, `PATCH /hr/departments/:id`;
`GET/POST /hr/employees`, `POST /hr/employees/import`,
`GET/PATCH /hr/employees/:id`;
`POST /hr/employees/:id/probation/confirm|extend`;
`POST /hr/employees/:id/documents`, `PATCH/DELETE .../documents/:documentId`;
`POST /hr/employees/:id/onboarding`, `PATCH .../onboarding/:taskId`.
