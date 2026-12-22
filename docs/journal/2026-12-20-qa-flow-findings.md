# QA flow findings (2026-12-20)

- Discounts: form defaulted to Full waiver + Lifetime — the most generous,
  longest option — so a hurried save could waive all fees forever. Defaults
  are now Percentage + Single term; full waiver/lifetime must be chosen.
  "Basis points" jargon replaced with plain "% off".
- Payroll/store wording: payslip button said only "Payslip" and vanished once
  created. Now "Create payslip" / "View payslip", and the error states creating
  a payslip does not transfer salary. Store orders empty state pointed at a
  "Sell page"; now "No sales yet. Use New sale to sell an item."
- Assessment future term: scores could be entered for a term that has not
  started. Create and bulk score entry now refuse a future term (Africa/Lagos
  school day) with a plain message. Correcting an existing score is unchanged.
- Expense categories: new-expense form silently pre-picked the first active
  category, so expenses could be filed under the wrong heading. Category must
  now be chosen explicitly. Date defaults to the Lagos day and cannot be in
  the future.
