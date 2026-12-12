-- PR #605 phase 2 / C10: cancelling an invoice withdraws its open
-- instalment requests into WITHDRAWN (spec §4, decision D-6). The status
-- CHECK from 20270124120000 only knew PENDING/COUNTERED/APPROVED/REJECTED,
-- so the server-set WITHDRAWN would have been refused by the database
-- (found by the C10 tests, not by reading). Widening only: every existing
-- value stays valid, no row changes. WITHDRAWN is deliberately NOT added to
-- the one-open-per-invoice partial index — a withdrawn request is closed.
--
-- Rollback (guard-and-refuse, maintainer policy PR #605): only if
--   SELECT COUNT(*) FROM installment_requests WHERE status = 'WITHDRAWN'
--   is 0 may the old CHECK be re-created. If any WITHDRAWN row exists, DO NOT
--   roll back and never rewrite it to REJECTED — it is the audit record of
--   phase-2 behaviour; forward-fix instead. Code rollback keeps this
--   migration in place (old code never writes WITHDRAWN).
ALTER TABLE installment_requests DROP CONSTRAINT installment_requests_status_check;
ALTER TABLE installment_requests ADD CONSTRAINT installment_requests_status_check
  CHECK (status IN ('PENDING', 'COUNTERED', 'APPROVED', 'REJECTED', 'WITHDRAWN'));
