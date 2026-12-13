-- Direct Bank Transfer, release hardening (issue #577, PR #580).
--
-- Adds: public payment links (no guardian sign-in); anonymous submitters on
-- checkouts and claims; checkout supersession when a school changes its bank
-- account; proof scan state. Touches ONLY tables introduced by migration
-- 20270127120000 (feature off everywhere, so they hold no production rows) plus
-- the new table. No SECURITY DEFINER function: the public token carries the
-- school id, so the link is read under that school's own RLS context.
--
-- Rollback (manual, in this order):
--   DROP TABLE public_payment_links CASCADE;  -- after the ALTERs below are undone
--   ALTER TABLE bank_transfer_claims DROP COLUMN public_link_id, DROP COLUMN submitter_ref,
--     DROP COLUMN proof_status, DROP COLUMN paid_to_previous_account;
--   ALTER TABLE bank_transfer_checkouts DROP COLUMN public_link_id, DROP COLUMN superseded_at;
--   (guardian_id NOT NULL cannot be restored while anonymous rows exist.)

CREATE TABLE public_payment_links (
  id TEXT PRIMARY KEY,
  school_id TEXT NOT NULL REFERENCES schools(id) ON DELETE RESTRICT,
  invoice_id TEXT NOT NULL REFERENCES invoices(id) ON DELETE RESTRICT,
  installment_id TEXT,
  student_id TEXT NOT NULL,
  token_hash TEXT NOT NULL,
  created_by TEXT NOT NULL,
  expires_at TIMESTAMP(3) NOT NULL,
  revoked_at TIMESTAMP(3),
  last_used_at TIMESTAMP(3),
  created_at TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE UNIQUE INDEX public_payment_links_token_hash_key ON public_payment_links(token_hash);
CREATE INDEX public_payment_links_school_id_invoice_id_idx ON public_payment_links(school_id, invoice_id);
ALTER TABLE public_payment_links ENABLE ROW LEVEL SECURITY;
ALTER TABLE public_payment_links FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON public_payment_links
  USING (school_id = current_setting('app.current_school_id', true))
  WITH CHECK (school_id = current_setting('app.current_school_id', true));

ALTER TABLE bank_transfer_checkouts
  ALTER COLUMN guardian_id DROP NOT NULL,
  ADD COLUMN public_link_id TEXT REFERENCES public_payment_links(id) ON DELETE RESTRICT,
  ADD COLUMN superseded_at TIMESTAMP(3),
  ADD CONSTRAINT bank_transfer_checkouts_one_submitter CHECK ((guardian_id IS NOT NULL) <> (public_link_id IS NOT NULL));

ALTER TABLE bank_transfer_claims
  ALTER COLUMN guardian_id DROP NOT NULL,
  ADD COLUMN public_link_id TEXT REFERENCES public_payment_links(id) ON DELETE RESTRICT,
  ADD COLUMN submitter_ref TEXT,
  ADD COLUMN proof_status TEXT CHECK (proof_status IN ('CLEAN', 'QUARANTINED')),
  ADD COLUMN paid_to_previous_account BOOLEAN NOT NULL DEFAULT false;
UPDATE bank_transfer_claims SET submitter_ref = 'g:' || guardian_id WHERE submitter_ref IS NULL;
UPDATE bank_transfer_claims SET proof_status = 'CLEAN' WHERE proof_ext IS NOT NULL AND proof_status IS NULL;
ALTER TABLE bank_transfer_claims
  ALTER COLUMN submitter_ref SET NOT NULL,
  ADD CONSTRAINT bank_transfer_claims_one_submitter CHECK ((guardian_id IS NOT NULL) <> (public_link_id IS NOT NULL)),
  ADD CONSTRAINT bank_transfer_claims_proof_state CHECK ((proof_ext IS NULL) = (proof_status IS NULL));

-- Retry safety is per SUBMITTER (a signed-in guardian or one public link), so a
-- key chosen by one can never replay another's claim.
DROP INDEX bank_transfer_claims_school_id_guardian_id_submission_key_key;
CREATE UNIQUE INDEX bank_transfer_claims_school_id_submitter_ref_submission_key_key
  ON bank_transfer_claims(school_id, submitter_ref, submission_key);
CREATE INDEX bank_transfer_claims_public_link_id_idx ON bank_transfer_claims(public_link_id) WHERE public_link_id IS NOT NULL;
