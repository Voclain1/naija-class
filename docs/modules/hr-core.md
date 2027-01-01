# HR core (Phases 1–3)

HR module for employee records. Phase 1 covers entitlement, departments,
employee profiles, document checklists, onboarding tasks, probation, CSV
import, and an employee detail slideover. Phase 2 (below) adds leave, cover,
attendance exceptions and self-service. Phase 3 (below) adds connected
payroll. Performance is a later phase.

## Entitlement (paid / pioneer / manual)

HR is entitled when the school is on a paid plan (`plan !== FREE`, source
`paid`), is pioneer-active (`School.pioneerGrantedAt`/`pioneerEndsAt`, source
`pioneer`), or has the operator-set `hr` feature switch on as a manual grant
(source `manual`) — the one rule in `docs/modules/plans.md` D6, shared with
payroll and Branches. Otherwise the API returns `HR_NOT_ENTITLED` and the web
page shows an upgrade/pioneer message. `FEATURES_DISABLED=hr` kills only the
manual path, never a paid or pioneer school. `GET /hr/entitlement` returns
`{ entitled, plan, source }` without throwing.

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

## Phase 2: leave, cover, attendance exceptions, self-service

Leave types seed lazily with Nigerian-school defaults (annual, sick,
maternity, paternity, casual, study, compassionate, unpaid); owner/admin can
add types. Staff request own leave (`hr.leave.request`, own HR profile only,
working days Mon-Fri, overlap + paid-balance checks, idempotency key).
Approvers (`hr.leave.approve`: owner/admin/Principal/Head/deputies — no pay,
salary or bank data) approve/reject; nobody approves their own leave except
owner/admin. Approved leave writes EXCUSED staff-attendance rows for working
days without overwriting a real clock-in. Balances are computed per calendar
year (entitled - approved - pending). Away-today, attendance exceptions
(absent/late/not-clocked-out/on-leave) and dated lesson cover (unique per
lesson+date, cover teacher cannot be on approved leave) sit on the HR page;
teachers get My leave self-service. Migration
`20270401120000_hr_leave_cover` adds the tables with RLS and grants the new
permissions to existing system roles. Health data is not part of HR leave.

## Phase 3: connected payroll

Payroll connected to the HR employee record, under the same entitlement as
the rest of HR (paid plan, pioneer-active, or manual `hr` switch; otherwise
`HR_NOT_ENTITLED`). Migration `20270403120000_hr_payroll` adds the tables
with RLS tenant isolation on `school_id`. All money is integer kobo, never
floats. Run creation and other money-moving or repeatable actions carry
idempotency keys, so a retry never creates a second run or double-applies a
deduction, and every payroll action writes an audit entry.

- **Salary structures and components.** A structure is a named set of
  earning and deduction components (for example basic, housing, transport,
  allowances); an employee is placed on a structure, with per-employee
  component overrides where the school needs them. A run snapshots the
  components it used, so later structure edits never rewrite a past run.
- **Pay profiles.** Each employee's pay profile holds bank details, tax
  identity and pension (RSA/PFA) details. Bank account, tax and pension
  identifiers are masked wherever they are displayed; the full values are
  used only where payment or remittance actually needs them.
- **Configurable statutory deductions.** PAYE bands, pension and NHF are
  school-configurable settings. SchoolKit ships starting defaults only and
  makes no statutory claim: the school must confirm the bands and rates
  with its accountant and its state Internal Revenue Service before relying
  on a run, and update the settings when they change.
- **Attendance inputs.** A run can take inputs from staff attendance and
  leave: unpaid-leave days and late arrivals feed the calculation where the
  school enables them. Absence deduction is **off by default** — a missing
  clock-in is not treated as an absence (Phase 2 rule) and never deducts
  pay unless the school deliberately switches absence deduction on.
- **Loans and advances.** Staff loans and salary advances are recorded
  against the employee with a repayment schedule; each run deducts the
  instalment due and reduces the outstanding balance, and the balance is
  visible on the pay profile.
- **Pro-rata joiners and leavers.** An employee who joins or leaves part-way
  through a pay period is paid pro-rata for the days worked in that period.
- **Maker-checker approval.** The bursar prepares (makes) a run; an owner
  or admin checks and approves it — the maker cannot approve their own run.
  A solo owner/admin with no second approver may self-approve, gated by
  password re-entry plus an explicit confirm. Deputies (Vice Principal,
  Assistant Head Teacher) have no payroll access at all, consistent with
  Phase 2: leave approval never exposes pay.
- **Immutable approved runs, supplementary corrections.** Once approved, a
  run and its payslips cannot be edited or deleted. A mistake is corrected
  with a supplementary run that references the original, so the original,
  the correction and the reason all stay on record.
- **Payslips, self-service own-only.** Each employee can view and download
  their own payslips; nobody can open another employee's payslip through
  self-service. Payslips show the component breakdown, deductions (PAYE,
  pension, NHF, loans/advances, unpaid leave where applied) and net pay.
- **Bank CSV export.** An approved run exports a generic bank CSV (account
  name/number, bank, amount) in naira, or an amount-in-kobo variant, for upload to the
  school's bank. Export requires `payroll.transfer` (owner/admin) and is
  audited, like a transfer, because it carries full bank details out of
  SchoolKit.
- **Remittance summary.** Each approved run produces a remittance summary
  of the PAYE, pension and NHF totals to remit, per employee and in total,
  so the school can pay the authorities and pension administrators from
  the same figures the payslips show.
- **Health data is excluded.** Payroll never reads or exposes health
  records; sick leave reaches payroll only as leave/attendance status, with
  no health detail.
