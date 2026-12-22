-- Student credit balances (docs/modules/student-credit.md): an append-only
-- ledger of money held for a student (overpayment / unapplied funds granted
-- as credit, applied to later invoices, reversed, or moved between students
-- by the authorised wrong-account flow). Balance = SUM(amount_kobo) per
-- (school_id, student_id); no mutable balance column.
--
-- Additive only, and inert until the per-school "student-credit" feature
-- switch is turned on (off by default, no seed turns it on): no existing
-- row, total or behaviour changes. Rollback is flag-off + code revert; the
-- table and its rows are retained so balances stay readable.
--
-- Keep the kind vocabulary IN SYNC with StudentCreditKind in
-- apps/api/src/modules/payments/student-credit.service.ts. REFUND_OUT,
-- MANUAL_GRANT and MANUAL_ADJUST are reserved kinds for the refund/manual
-- flows in the module doc; this migration ships the full vocabulary so
-- those flows need no CHECK-widening migration later.

CREATE TABLE "student_credit_entries" (
  "id" TEXT NOT NULL,
  "school_id" TEXT NOT NULL,
  "student_id" TEXT NOT NULL,
  "kind" TEXT NOT NULL,
  "amount_kobo" INTEGER NOT NULL,
  "source_payment_id" TEXT,
  "source_invoice_id" TEXT,
  "target_invoice_id" TEXT,
  "reverses_entry_id" TEXT,
  "reference" TEXT NOT NULL,
  "reason" TEXT,
  "evidence_note" TEXT,
  "created_by" TEXT,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "student_credit_entries_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "student_credit_entries_kind_check" CHECK (
    "kind" IN (
      'GRANT', 'APPLY', 'REVERSE_GRANT', 'REVERSE_APPLY', 'REFUND_OUT',
      'WRONG_ACCOUNT_OUT', 'WRONG_ACCOUNT_IN', 'MANUAL_GRANT', 'MANUAL_ADJUST'
    )
  ),
  -- Signed amounts, direction fixed per kind. MANUAL_ADJUST may go either
  -- way (it is the correction kind) but never zero: a zero entry is noise
  -- that would still consume an idempotency reference.
  CONSTRAINT "student_credit_entries_amount_check" CHECK (
    "amount_kobo" <> 0
    AND (
      ("kind" IN ('GRANT', 'MANUAL_GRANT', 'WRONG_ACCOUNT_IN', 'REVERSE_APPLY') AND "amount_kobo" > 0)
      OR ("kind" IN ('APPLY', 'REFUND_OUT', 'WRONG_ACCOUNT_OUT', 'REVERSE_GRANT') AND "amount_kobo" < 0)
      OR "kind" = 'MANUAL_ADJUST'
    )
  ),
  -- Provenance shape per kind: an APPLY (and its reversal) names the invoice
  -- it paid; a reversal names the entry it reverses and nothing else does.
  CONSTRAINT "student_credit_entries_target_check" CHECK (
    ("kind" IN ('APPLY', 'REVERSE_APPLY') AND "target_invoice_id" IS NOT NULL)
    OR ("kind" NOT IN ('APPLY', 'REVERSE_APPLY') AND "target_invoice_id" IS NULL)
  ),
  CONSTRAINT "student_credit_entries_reverses_check" CHECK (
    ("kind" IN ('REVERSE_GRANT', 'REVERSE_APPLY') AND "reverses_entry_id" IS NOT NULL)
    OR ("kind" NOT IN ('REVERSE_GRANT', 'REVERSE_APPLY') AND "reverses_entry_id" IS NULL)
  ),
  CONSTRAINT "student_credit_entries_reference_check" CHECK (length(btrim("reference")) > 0),
  CONSTRAINT "student_credit_entries_school_fkey" FOREIGN KEY ("school_id")
    REFERENCES "schools"("id") ON DELETE RESTRICT ON UPDATE NO ACTION
);

-- Idempotency: one entry per (school, kind, reference). A replayed grant /
-- apply returns the original row; the wrong-account pair shares one
-- reference across its two kinds.
CREATE UNIQUE INDEX "student_credit_entries_school_kind_reference_key"
  ON "student_credit_entries" ("school_id", "kind", "reference");
-- An entry is reversed at most once, whatever reference the reversal uses.
CREATE UNIQUE INDEX "student_credit_entries_reverses_entry_key"
  ON "student_credit_entries" ("reverses_entry_id")
  WHERE "reverses_entry_id" IS NOT NULL;
CREATE INDEX "student_credit_entries_school_student_created_idx"
  ON "student_credit_entries" ("school_id", "student_id", "created_at", "id");
CREATE INDEX "student_credit_entries_school_source_payment_idx"
  ON "student_credit_entries" ("school_id", "source_payment_id");
CREATE INDEX "student_credit_entries_school_target_invoice_idx"
  ON "student_credit_entries" ("school_id", "target_invoice_id");

ALTER TABLE "student_credit_entries" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "student_credit_entries" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "student_credit_entries"
  USING (school_id = current_setting('app.current_school_id', true))
  WITH CHECK (school_id = current_setting('app.current_school_id', true));

-- Append-only: corrections are new entries (REVERSE_* / MANUAL_ADJUST),
-- never edits. The one escape is whole-school deletion by the platform
-- (schools.deletion_started_at set inside the delete transaction), the same
-- escape store_movements_append_only() allows; normal operation, including
-- a school admin, can never update or delete a credit entry.
CREATE FUNCTION student_credit_entries_append_only() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' AND EXISTS (
    SELECT 1 FROM schools WHERE id = OLD.school_id AND deletion_started_at IS NOT NULL
  ) THEN
    RETURN OLD;
  END IF;
  RAISE EXCEPTION 'student_credit_entries is append-only; record a reversing entry instead';
END;
$$;
CREATE TRIGGER student_credit_entries_append_only
  BEFORE UPDATE OR DELETE ON "student_credit_entries"
  FOR EACH ROW EXECUTE FUNCTION student_credit_entries_append_only();

-- Least privilege for the runtime role: read and append, plus DELETE only
-- for the whole-school purge the trigger escape above exists for. No UPDATE
-- privilege at all, and TRUNCATE (which bypasses row triggers) is revoked.
REVOKE UPDATE, TRUNCATE ON "student_credit_entries" FROM PUBLIC, app_user;
GRANT SELECT, INSERT, DELETE ON "student_credit_entries" TO app_user;
