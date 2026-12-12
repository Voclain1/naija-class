-- Academic & Results Flexibility 2.0 / Stage 1 (docs/modules/academic-flexibility.md).
--
-- ADDITIVE and restart-safe in intent: nothing is dropped except one unique
-- index that is replaced by a wider one in the same statement block, no row is
-- deleted, and every existing score keeps pointing at the same component row.
-- Each existing school's single component set becomes revision 1 (same
-- component ids), and the school default points at it, so a school keeps
-- operating exactly as before with no manual step.
--
-- Rollback: this release's code reads the new columns, so roll the CODE back
-- first (the old code ignores them). The columns and tables can then stay; they
-- are harmless to the previous release. Only the replaced unique index differs:
-- (school_id, revision_id, key) is strictly looser than (school_id, scheme_id,
-- key) for a school with one revision, so the previous code still works.
-- A forward fix is always preferred; see the runbook in the module doc.

-- 1. Revisions ---------------------------------------------------------------
CREATE TABLE "grading_scheme_revisions" (
  "id"           TEXT NOT NULL,
  "school_id"    TEXT NOT NULL,
  "scheme_id"    TEXT NOT NULL,
  "version"      INTEGER NOT NULL,
  "summary"      TEXT NOT NULL,
  "created_by"   TEXT,
  "reason"       TEXT,
  "operation_id" TEXT,
  "created_at"   TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "grading_scheme_revisions_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "grading_scheme_revisions_school_id_scheme_id_version_key"
  ON "grading_scheme_revisions" ("school_id", "scheme_id", "version");
CREATE INDEX "grading_scheme_revisions_school_id_idx" ON "grading_scheme_revisions" ("school_id");
ALTER TABLE "grading_scheme_revisions"
  ADD CONSTRAINT "grading_scheme_revisions_scheme_id_fkey"
  FOREIGN KEY ("scheme_id") REFERENCES "grading_schemes" ("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- 2. New columns, nullable until backfilled ------------------------------------
ALTER TABLE "grading_schemes" ADD COLUMN IF NOT EXISTS "current_revision_id" TEXT;
ALTER TABLE "grading_components" ADD COLUMN IF NOT EXISTS "revision_id" TEXT;
ALTER TABLE "grading_components" ADD COLUMN IF NOT EXISTS "source_component_id" TEXT;
ALTER TABLE "terms" ADD COLUMN IF NOT EXISTS "grading_revision_id" TEXT;

-- 3. Backfill: one version-1 revision per existing scheme ----------------------
-- Idempotent: only schemes without a revision yet are touched.
INSERT INTO "grading_scheme_revisions" ("id", "school_id", "scheme_id", "version", "summary", "created_at")
SELECT gen_random_uuid()::text,
       s."school_id",
       s."id",
       1,
       COALESCE(
         (SELECT string_agg(c."label" || ' ' || c."weight"::text, ' + ' ORDER BY c."order_index")
            FROM "grading_components" c WHERE c."scheme_id" = s."id"),
         s."name"),
       s."created_at"
FROM "grading_schemes" s
WHERE NOT EXISTS (SELECT 1 FROM "grading_scheme_revisions" r WHERE r."scheme_id" = s."id");

UPDATE "grading_components" c
   SET "revision_id" = r."id"
  FROM "grading_scheme_revisions" r
 WHERE r."scheme_id" = c."scheme_id" AND r."version" = 1 AND c."revision_id" IS NULL;

UPDATE "grading_schemes" s
   SET "current_revision_id" = r."id"
  FROM "grading_scheme_revisions" r
 WHERE r."scheme_id" = s."id" AND r."version" = 1 AND s."current_revision_id" IS NULL;

ALTER TABLE "grading_schemes"    ALTER COLUMN "current_revision_id" SET NOT NULL;
ALTER TABLE "grading_components" ALTER COLUMN "revision_id" SET NOT NULL;

ALTER TABLE "grading_components"
  ADD CONSTRAINT "grading_components_revision_id_fkey"
  FOREIGN KEY ("revision_id") REFERENCES "grading_scheme_revisions" ("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Keys are unique within a revision, not within the whole scheme.
DROP INDEX IF EXISTS "grading_components_school_id_scheme_id_key_key";
CREATE UNIQUE INDEX "grading_components_school_id_revision_id_key_key"
  ON "grading_components" ("school_id", "revision_id", "key");
CREATE INDEX "grading_components_school_id_revision_id_idx"
  ON "grading_components" ("school_id", "revision_id");

-- 4. Defence in depth: a component's weight is what its scores MEAN ------------
-- Scores are stored in already-weighted units, so re-weighting a component that
-- has scores would silently rewrite every total built on them. The application
-- never does this (a change creates a new revision); this trigger makes the
-- database refuse it too, whoever connects.
CREATE OR REPLACE FUNCTION grading_component_weight_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW."weight" IS DISTINCT FROM OLD."weight"
     AND EXISTS (SELECT 1 FROM "assessment_scores" s WHERE s."component_id" = OLD."id") THEN
    RAISE EXCEPTION 'grading component % has scores; create a new grading revision instead of changing its weight', OLD."id"
      USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER "grading_component_weight_guard"
  BEFORE UPDATE OF "weight" ON "grading_components"
  FOR EACH ROW EXECUTE FUNCTION grading_component_weight_guard();

-- 5. Operations, snapshots -----------------------------------------------------
CREATE TABLE "academic_change_operations" (
  "id"                  TEXT NOT NULL,
  "school_id"           TEXT NOT NULL,
  "kind"                TEXT NOT NULL,
  "status"              TEXT NOT NULL,
  "risk_level"          TEXT NOT NULL,
  "actor_id"            TEXT NOT NULL,
  "actor_role"          TEXT NOT NULL,
  "proposal"            JSONB NOT NULL,
  "proposal_hash"       TEXT NOT NULL,
  "base_revision_id"    TEXT NOT NULL,
  "impact"              JSONB NOT NULL,
  "impact_fingerprint"  TEXT NOT NULL,
  "confirmation"        JSONB NOT NULL,
  "token_hash"          TEXT NOT NULL,
  "token_expires_at"    TIMESTAMP(3) NOT NULL,
  "token_used_at"       TIMESTAMP(3),
  "idempotency_key"     TEXT,
  "confirmed_by"        TEXT,
  "confirmation_method" TEXT,
  "reason"              TEXT,
  "snapshot_id"         TEXT,
  "result"              JSONB,
  "error_code"          TEXT,
  "progress"            JSONB,
  "created_at"          TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "executed_at"         TIMESTAMP(3),
  "completed_at"        TIMESTAMP(3),
  CONSTRAINT "academic_change_operations_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "academic_change_operations_school_id_actor_id_idempotency_key_key"
  ON "academic_change_operations" ("school_id", "actor_id", "idempotency_key");
CREATE INDEX "academic_change_operations_school_id_created_at_idx"
  ON "academic_change_operations" ("school_id", "created_at");
CREATE INDEX "academic_change_operations_school_id_status_idx"
  ON "academic_change_operations" ("school_id", "status");

CREATE TABLE "academic_snapshots" (
  "id"             TEXT NOT NULL,
  "school_id"      TEXT NOT NULL,
  "operation_id"   TEXT NOT NULL,
  "description"    TEXT NOT NULL,
  "created_by"     TEXT NOT NULL,
  "scope"          JSONB NOT NULL,
  "previous_state" JSONB NOT NULL,
  "new_state"      JSONB NOT NULL,
  "row_count"      INTEGER NOT NULL,
  "status"         TEXT NOT NULL,
  "expires_at"     TIMESTAMP(3) NOT NULL,
  "restored_at"    TIMESTAMP(3),
  "restored_by"    TEXT,
  "restore_result" JSONB,
  "created_at"     TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "academic_snapshots_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "academic_snapshots_school_id_created_at_idx" ON "academic_snapshots" ("school_id", "created_at");
CREATE INDEX "academic_snapshots_school_id_operation_id_idx" ON "academic_snapshots" ("school_id", "operation_id");

CREATE TABLE "academic_snapshot_rows" (
  "id"          TEXT NOT NULL,
  "school_id"   TEXT NOT NULL,
  "snapshot_id" TEXT NOT NULL,
  "table_name"  TEXT NOT NULL,
  "row_id"      TEXT NOT NULL,
  "payload"     JSONB NOT NULL,
  CONSTRAINT "academic_snapshot_rows_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "academic_snapshot_rows_school_id_snapshot_id_table_name_idx"
  ON "academic_snapshot_rows" ("school_id", "snapshot_id", "table_name");
ALTER TABLE "academic_snapshot_rows"
  ADD CONSTRAINT "academic_snapshot_rows_snapshot_id_fkey"
  FOREIGN KEY ("snapshot_id") REFERENCES "academic_snapshots" ("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- 6. Row-level security: same flat tenant policy as every tenant table ---------
ALTER TABLE grading_scheme_revisions ENABLE ROW LEVEL SECURITY;
ALTER TABLE grading_scheme_revisions FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON grading_scheme_revisions
  USING (school_id = current_setting('app.current_school_id', true))
  WITH CHECK (school_id = current_setting('app.current_school_id', true));

ALTER TABLE academic_change_operations ENABLE ROW LEVEL SECURITY;
ALTER TABLE academic_change_operations FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON academic_change_operations
  USING (school_id = current_setting('app.current_school_id', true))
  WITH CHECK (school_id = current_setting('app.current_school_id', true));

ALTER TABLE academic_snapshots ENABLE ROW LEVEL SECURITY;
ALTER TABLE academic_snapshots FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON academic_snapshots
  USING (school_id = current_setting('app.current_school_id', true))
  WITH CHECK (school_id = current_setting('app.current_school_id', true));

ALTER TABLE academic_snapshot_rows ENABLE ROW LEVEL SECURITY;
ALTER TABLE academic_snapshot_rows FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON academic_snapshot_rows
  USING (school_id = current_setting('app.current_school_id', true))
  WITH CHECK (school_id = current_setting('app.current_school_id', true));
