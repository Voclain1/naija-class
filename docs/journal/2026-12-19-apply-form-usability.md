# Usability: public admission (apply) form (2026-12-19)

Draft only — no merge/deploy without Voclain's approval. Portal only
(`apps/portal` + docs). No API, schema, permission or copy-meaning change;
server validation is unchanged and remains the authority.
Base: main `49548284`. From the 19 Dec usability priority (live-mobile-QA
findings: apply validation / autosave / anchor / dropdown / dead-end /
loading / search / duplicate).

## Changes
- Validation: the form was `noValidate` with only consent/document/gender
  checked in the browser, so every other mistake came back as one server
  message at the bottom. Now every core field, school-required field and
  question, second-guardian completeness, email/phone shape, future date
  of birth, document presence/size/type and consent are checked before
  sending, mirroring the API schema. Required fields are marked `*`.
- Anchor: an error summary at the top links (anchor + focus + scroll) to
  each invalid field; the first invalid field is focused on submit; every
  field carries `aria-invalid`/`aria-describedby` and an inline message.
- Autosave: answers save to `sessionStorage` (this tab only) after a short
  pause and restore on refresh, with a "clear saved answers" control.
  Documents, consent and the honeypot are never saved; the draft clears
  once the application sends.
- Dropdown/search: with more than 8 open classes a search box filters the
  class dropdown (the chosen class is always kept, no-match is explained);
  selects are required-marked and error-linked; field height raised to
  44px tap targets.
- Loading/dead-ends: loading is announced (`aria-live`); the form fetch
  times out after 15s into a retry state instead of a skeleton forever;
  missing-school, load-error, admissions-closed and no-open-class states
  each say what to do next, with retry where retry can help.
- Duplicate: a synchronous submit guard plus busy state stops a double
  tap sending twice; the same file attached to two document slots is
  flagged as a likely picking mistake.

## Limits (honest)
- Drafts are tab-scoped by design (shared-device privacy): closing the tab
  loses the draft, and documents must be re-attached after a refresh.
- Client validation mirrors the API rules at this head; if the schema
  changes, `apps/portal/src/lib/apply-form.ts` must change with it. The
  server still rejects anything the browser lets through.
- No live-device visual pass yet; CI + a 360/390px check on the apply page
  are the gates before merge.

## Tests
- `apps/portal/src/lib/apply-form.spec.ts`: complete form passes; every
  missing/wrong field named by id; half-started second guardian; duplicate
  document file; draft round-trip/empty/malformed; class search keeps the
  chosen class.
- Existing e2e `admissions-apply.spec.ts` consent wording preserved.
- Full CI on the draft head is the gate; local staging is a partial
  snapshot, not a full checkout.
