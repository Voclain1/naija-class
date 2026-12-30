# 2026-12-30 — Payroll account number

## Today's outcome
A school can save each staff member's bank name, 10-digit account number
and name on the account, and see it (masked) where payroll is run.

## Decisions
- The gap was reachability, not storage: `StaffBankAccount` (CP4a) had an
  API but no web screen, and saving required a Paystack bank code +
  recipient, so Finance Payroll showed no account-number field at all.
  HR pay profiles already held bank details, buried below payroll
  settings and salary structures.
- One row, two save paths: with a bank code the existing Paystack
  verify-then-save flow runs unchanged; without one, bank name + account
  number + account name save manually for schools paying from their own
  bank app. A manual account has no recipient, and a Paystack transfer
  refuses it (`BANK_ACCOUNT_NOT_VERIFIED`) instead of guessing.
- Owner/admin only (`payroll.transfer`) for reading or changing staff
  bank accounts — the bursar runs payroll but does not see account
  numbers. Every DTO is masked to the last 4; audit metadata keeps
  last-4 + verified flag only. Nothing reaches AI, portals or exports;
  the HR bank-file export remains the one intended full-number exit.
- UI: bank account section on the staff page beside monthly salary;
  masked bank column (or "No account — add one") on Finance Payroll;
  HR "People's pay" moved above salary structures.
- Migration `20270409120000_staff_bank_account_bank_name`: adds
  `bank_name`, makes `bank_code`/`paystack_recipient_code` nullable.
  Existing verified rows are untouched.

## Stuck on
- No bank picker yet, so the web form saves manually; verification still
  needs a bank code through the API. A bank list would let the form
  offer verify-before-save.
