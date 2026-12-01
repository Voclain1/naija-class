-- Direct Bank Transfer (issue #577, docs/direct-bank-transfer-api.md).
--
-- Additive and reversible: one defaulted column and two new tables. No data in
-- any existing table is updated, no school is switched on (the column defaults
-- to false and the platform switch `direct-bank-transfer` is off for every
-- school). Both tables are FORCE-RLS tenant tables; no SECURITY DEFINER function
-- is added (the count in CLAUDE.md stays 23).
--
-- Rollback (manual, in this order):
--   DROP TABLE bank_transfer_claims; DROP TABLE bank_transfer_checkouts;
--   ALTER TABLE schools DROP COLUMN direct_bank_transfer_enabled;

ALTER TABLE schools ADD COLUMN direct_bank_transfer_enabled BOOLEAN NOT NULL DEFAULT false;

CREATE TABLE bank_transfer_checkouts (
  id TEXT PRIMARY KEY,
  school_id TEXT NOT NULL REFERENCES schools(id) ON DELETE RESTRICT,
  invoice_id TEXT NOT NULL REFERENCES invoices(id) ON DELETE RESTRICT,
  installment_id TEXT,
  student_id TEXT NOT NULL,
  guardian_id TEXT NOT NULL,
  expected_kobo INTEGER NOT NULL CHECK (expected_kobo > 0),
  reference_code TEXT NOT NULL,
  bank_name TEXT NOT NULL,
  account_name TEXT NOT NULL,
  account_number TEXT NOT NULL CHECK (account_number ~ '^[0-9]{10}$'),
  destination_fingerprint TEXT NOT NULL,
  expires_at TIMESTAMP(3) NOT NULL,
  created_at TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE UNIQUE INDEX bank_transfer_checkouts_school_id_reference_code_key
  ON bank_transfer_checkouts(school_id, reference_code);
CREATE INDEX bank_transfer_checkouts_school_id_invoice_id_guardian_id_idx
  ON bank_transfer_checkouts(school_id, invoice_id, guardian_id);

CREATE TABLE bank_transfer_claims (
  id TEXT PRIMARY KEY,
  school_id TEXT NOT NULL REFERENCES schools(id) ON DELETE RESTRICT,
  checkout_id TEXT NOT NULL REFERENCES bank_transfer_checkouts(id) ON DELETE RESTRICT,
  invoice_id TEXT NOT NULL REFERENCES invoices(id) ON DELETE RESTRICT,
  installment_id TEXT,
  student_id TEXT NOT NULL,
  guardian_id TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('PENDING', 'APPROVED', 'REJECTED')),
  claimed_kobo INTEGER NOT NULL CHECK (claimed_kobo > 0),
  payer_name TEXT NOT NULL CHECK (char_length(payer_name) BETWEEN 2 AND 120),
  transferred_at TIMESTAMP(3) NOT NULL,
  bank_reference TEXT CHECK (char_length(bank_reference) <= 64),
  proof_ext TEXT CHECK (proof_ext IN ('jpg', 'png', 'pdf')),
  proof_mime TEXT CHECK (proof_mime IN ('image/jpeg', 'image/png', 'application/pdf')),
  proof_bytes INTEGER CHECK (proof_bytes > 0 AND proof_bytes <= 5242880),
  submission_key TEXT NOT NULL,
  submission_hash TEXT NOT NULL,
  resubmission_of TEXT REFERENCES bank_transfer_claims(id) ON DELETE RESTRICT,
  decided_at TIMESTAMP(3),
  decided_by TEXT,
  verified_kobo INTEGER CHECK (verified_kobo > 0),
  applied_kobo INTEGER CHECK (applied_kobo >= 0),
  bank_txn_id TEXT,
  bank_txn_norm TEXT,
  bank_credited_at TIMESTAMP(3),
  payment_id TEXT REFERENCES payments(id) ON DELETE RESTRICT,
  reject_reason TEXT,
  reject_note TEXT CHECK (char_length(reject_note) <= 300),
  allow_resubmission BOOLEAN NOT NULL DEFAULT true,
  decision_note TEXT CHECK (char_length(decision_note) <= 300),
  created_at TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP(3) NOT NULL,
  -- An approved claim is always fully described and linked to its payment; a
  -- pending or rejected one never carries posting fields.
  CONSTRAINT bank_transfer_claims_approved_complete CHECK (
    (status = 'APPROVED' AND payment_id IS NOT NULL AND verified_kobo IS NOT NULL AND applied_kobo IS NOT NULL
       AND bank_txn_norm IS NOT NULL AND bank_credited_at IS NOT NULL AND decided_at IS NOT NULL)
    OR (status <> 'APPROVED' AND payment_id IS NULL AND bank_txn_norm IS NULL)
  )
);
CREATE UNIQUE INDEX bank_transfer_claims_payment_id_key ON bank_transfer_claims(payment_id);
-- Retry safety per parent: the same form key can only ever produce one claim.
CREATE UNIQUE INDEX bank_transfer_claims_school_id_guardian_id_submission_key_key
  ON bank_transfer_claims(school_id, guardian_id, submission_key);
-- One bank transaction posts once per school, whatever invoice it was claimed against.
CREATE UNIQUE INDEX bank_transfer_claims_one_approval_per_bank_txn
  ON bank_transfer_claims(school_id, bank_txn_norm) WHERE status = 'APPROVED';
-- One open claim per checkout; a rejected one is history, the parent resubmits a new one.
CREATE UNIQUE INDEX bank_transfer_claims_one_pending_per_checkout
  ON bank_transfer_claims(checkout_id) WHERE status = 'PENDING';
CREATE INDEX bank_transfer_claims_school_id_status_created_at_idx
  ON bank_transfer_claims(school_id, status, created_at);
CREATE INDEX bank_transfer_claims_school_id_invoice_id_idx ON bank_transfer_claims(school_id, invoice_id);

ALTER TABLE bank_transfer_checkouts ENABLE ROW LEVEL SECURITY;
ALTER TABLE bank_transfer_checkouts FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON bank_transfer_checkouts
  USING (school_id = current_setting('app.current_school_id', true))
  WITH CHECK (school_id = current_setting('app.current_school_id', true));

ALTER TABLE bank_transfer_claims ENABLE ROW LEVEL SECURITY;
ALTER TABLE bank_transfer_claims FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON bank_transfer_claims
  USING (school_id = current_setting('app.current_school_id', true))
  WITH CHECK (school_id = current_setting('app.current_school_id', true));
