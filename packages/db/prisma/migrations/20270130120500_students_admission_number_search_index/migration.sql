-- Direct Bank Transfer v1.2, student finance search: prefix index (docs/direct-bank-transfer-api.md §17).
-- CREATE INDEX CONCURRENTLY, alone in its file (see 20270130120200_payments_receipt_retry_index for why, and for
-- the INVALID-index caveat). Writers to `students` are not blocked while it builds.
-- Rollback: DROP INDEX students_school_lower_admission_number_idx;
CREATE INDEX CONCURRENTLY IF NOT EXISTS students_school_lower_admission_number_idx ON students (school_id, lower(admission_number) text_pattern_ops);
