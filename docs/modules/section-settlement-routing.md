# Module: Section settlement routing

## Purpose

Some schools run Nursery/Primary and Secondary as one school on SchoolKit but
keep the money in two different bank accounts (first case: Win-Right Kings
Academy, 2026-12-31 — a Zenith account for Secondary, an Access account for
Nursery & Primary). Before this module one tenant had exactly one settlement
set: one direct-transfer destination and one Paystack subaccount/split on the
`School` row, so every parent was told to pay the same account.

## Minimum to ship

- Two sections: `NURSERY_PRIMARY` (stages NURSERY, KG, PRIMARY) and
  `SECONDARY` (stages JSS, SSS). A school may configure either, both, or
  neither.
- One optional `school_settlement_accounts` row per (school, section) holding
  the same fields the school row holds today: bank name / account name /
  account number + show-to-parents toggle, and Paystack subaccount code /
  split code + enabled toggle.
- **A configured section row is authoritative for that section.** If it exists,
  that section's parents are only ever offered that row's destination and that
  row's Paystack subaccount — never the school-level account. An incomplete
  section row means the method is unavailable for that section (fail closed),
  because silently falling back would send Secondary money to the
  Nursery/Primary account, which is the exact harm this module exists to stop.
- No section row → today's behaviour, unchanged: the school-level fields.
  Every existing school is unaffected until it configures a section.
- The section for an invoice comes from the invoice's issuance-time class arm
  snapshot (`Invoice.classArmId` → class level stage), falling back to the
  student's enrollment for the invoice's term, then to the student's most
  recent enrollment. Wallet top-ups and collection identity use the student's
  most recent enrollment. No stage found → school-level fields.
- Every checkout surface resolves through one helper
  (`apps/api/src/modules/bank-transfers/settlement-routing.ts`): guardian
  bank-transfer page/checkout/claim, payment options, public payment link
  page + online start, guardian Paystack invoice payment, wallet top-up,
  staff Paystack init, shareable payment-link availability, reminder
  checkout-method check, collection identity, portal wallet settlement, and
  the archived payment-request split verification.
- Settings: owner/admin manage section accounts under
  `GET|PUT|DELETE /finance/bank-transfer/settings/sections[/:section]`
  (bursar may read). Changing a destination re-asks for the password, audits
  old → new, and supersedes open bank-transfer checkouts, exactly like the
  school-level destination. Deleting a section row returns that section to
  the school-level account and also needs the password.
- Paystack codes on a section row are set by the operator flow only in this
  slice: the settings API accepts them from owner/admin the same way
  `PATCH /schools/me` accepts the school-level code (verified against
  Paystack before saving). Assisted setup still creates the school-level
  subaccount; creating a second subaccount for a section is an operator
  action in Paystack, then the code is pasted here. Split code is stored for
  payment-link verification; changing the subaccount clears the split.

## Out of scope

- More than two sections, per-class or per-stage accounts.
- Assisted-setup requests per section (operator creates subaccounts manually).
- Virtual-account (collection) provider routing — the collection identity
  shows the routed direct-transfer settlement; provider VAs are unchanged.
- Re-routing payments already made, or checkouts already issued (they keep
  their snapshot; a destination change supersedes open checkouts as today).
- Branches (two tenants) remain the answer when sections need separate
  students/fees/staff, not just separate accounts.

## Data model

`SchoolSettlementAccount` (`school_settlement_accounts`), FORCE RLS by
`school_id`, unique `(school_id, section)`, additive migration
`20270411120000_section_settlement_routing`. `SettlementSection` enum.

## Acceptance criteria

1. School with no section rows: every surface behaves exactly as before.
2. Secondary invoice, both sections configured: guardian checkout shows the
   Secondary account; Nursery invoice shows the Nursery/Primary account.
3. Section row present but bank details incomplete/disabled: bank transfer
   unavailable for that section even if the school-level account is complete.
4. Paystack checkout (guardian, public link, staff) for a Secondary invoice
   initializes against the Secondary subaccount; a pending checkout started
   against a different subaccount is not reused.
5. Claim submission against a section checkout is not treated as superseded
   merely because it differs from the school-level destination.
6. Cross-tenant: section rows are invisible and unusable from another school
   (RLS + school-scoped queries).
7. Destination change without the current password is refused; with it, the
   change is audited old → new and open checkouts are superseded.
8. Removing a section row returns that section to the school-level account.

## Risks

- A school configures one section and forgets the other: the unconfigured
  section keeps using the school-level account. The settings UI shows both
  sections and what each currently routes to, so this is visible, not silent.
- Personal-name accounts (both Win-Right accounts) may be queried by Paystack
  subaccount verification; warn the school before operator submission.
- Stage derivation for old invoices without an arm snapshot depends on
  enrollment history; the fallback order above is the contract.
