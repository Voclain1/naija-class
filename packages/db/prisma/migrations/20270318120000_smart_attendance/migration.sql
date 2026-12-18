-- CreateTable
CREATE TABLE "presence_policies" (
    "school_id" TEXT NOT NULL,
    "enabled" BOOLEAN NOT NULL DEFAULT false,
    "version" INTEGER NOT NULL DEFAULT 1,
    "weekdays" INTEGER[],
    "student_arrival" INTEGER NOT NULL,
    "staff_arrival" INTEGER NOT NULL,
    "grace_minutes" INTEGER NOT NULL,

    CONSTRAINT "presence_policies_pkey" PRIMARY KEY ("school_id")
);

-- CreateTable
CREATE TABLE "presence_stations" (
    "id" TEXT NOT NULL,
    "school_id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "operator_id" TEXT NOT NULL,
    "direction" TEXT NOT NULL,
    "enabled" BOOLEAN NOT NULL DEFAULT false,

    CONSTRAINT "presence_stations_pkey" PRIMARY KEY ("school_id","id")
);

-- CreateTable
CREATE TABLE "presence_events" (
    "id" TEXT NOT NULL,
    "school_id" TEXT NOT NULL,
    "ordinal" BIGSERIAL NOT NULL,
    "actor_id" TEXT NOT NULL,
    "holder_id" TEXT NOT NULL,
    "holder_kind" TEXT NOT NULL,
    "station_id" TEXT,
    "card_id" TEXT,
    "reference_id" TEXT,
    "action" TEXT NOT NULL,
    "outcome" TEXT NOT NULL,
    "reason" TEXT,
    "school_day" DATE NOT NULL,
    "captured_at" TIMESTAMP(3) NOT NULL,
    "received_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "policy_version" INTEGER NOT NULL,

    CONSTRAINT "presence_events_pkey" PRIMARY KEY ("school_id","id")
);

-- CreateTable
CREATE TABLE "presence_days" (
    "school_id" TEXT NOT NULL,
    "holder_id" TEXT NOT NULL,
    "holder_kind" TEXT NOT NULL,
    "school_day" DATE NOT NULL,
    "policy_version" INTEGER NOT NULL,
    "arrival_cutoff" INTEGER,
    "first_in" TIMESTAMP(3),
    "last_out" TIMESTAMP(3),
    "open_since" TIMESTAMP(3),
    "completed_minutes" INTEGER NOT NULL DEFAULT 0,
    "review_required" BOOLEAN NOT NULL DEFAULT false,

    CONSTRAINT "presence_days_pkey" PRIMARY KEY ("school_id","holder_kind","holder_id","school_day")
);

-- CreateIndex
CREATE INDEX "presence_stations_school_id_operator_id_idx" ON "presence_stations"("school_id", "operator_id");

-- CreateIndex
CREATE UNIQUE INDEX "presence_events_ordinal_key" ON "presence_events"("ordinal");

-- CreateIndex
CREATE INDEX "presence_events_holder_day_idx" ON "presence_events"("school_id", "holder_kind", "holder_id", "school_day", "ordinal");

-- CreateIndex
CREATE INDEX "presence_events_school_id_school_day_ordinal_idx" ON "presence_events"("school_id", "school_day", "ordinal");

-- CreateIndex
CREATE INDEX "presence_days_school_id_school_day_holder_kind_holder_id_idx" ON "presence_days"("school_id", "school_day", "holder_kind", "holder_id");

-- AddForeignKey
ALTER TABLE "presence_events" ADD CONSTRAINT "presence_events_school_id_station_id_fkey" FOREIGN KEY ("school_id", "station_id") REFERENCES "presence_stations"("school_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "presence_events" ADD CONSTRAINT "presence_events_school_id_reference_id_fkey" FOREIGN KEY ("school_id", "reference_id") REFERENCES "presence_events"("school_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Runtime policy and projection checks. History is never mutated by app_user.
ALTER TABLE presence_policies ADD CONSTRAINT presence_policy_bounds CHECK (
  version > 0 AND weekdays IS NOT NULL AND weekdays <@ ARRAY[1,2,3,4,5,6,7]
  AND student_arrival BETWEEN 0 AND 1439 AND staff_arrival BETWEEN 0 AND 1439
  AND grace_minutes BETWEEN 0 AND 120
);
ALTER TABLE presence_stations ADD CONSTRAINT presence_station_direction CHECK (direction IN ('IN','OUT','BOTH'));
ALTER TABLE presence_events ADD CONSTRAINT presence_event_shape CHECK (
  holder_kind IN ('STUDENT','STAFF') AND action IN ('IN','OUT','VOID') AND captured_at <= received_at
  AND (
    (station_id IS NOT NULL AND card_id IS NOT NULL AND reference_id IS NULL AND reason IS NULL
      AND action IN ('IN','OUT') AND outcome IN ('RECORDED','ALREADY_IN','NO_OPEN_VISIT'))
    OR
    (station_id IS NULL AND card_id IS NULL AND reference_id IS NOT NULL AND reason IS NOT NULL AND outcome = 'CORRECTED')
  )
);
CREATE UNIQUE INDEX presence_event_one_void ON presence_events(school_id, reference_id) WHERE action = 'VOID';
ALTER TABLE presence_days ADD CONSTRAINT presence_day_shape CHECK (
  holder_kind IN ('STUDENT','STAFF') AND completed_minutes BETWEEN 0 AND 1440
);

ALTER TABLE presence_policies ENABLE ROW LEVEL SECURITY;
ALTER TABLE presence_policies FORCE ROW LEVEL SECURITY;
CREATE POLICY presence_policies_tenant ON presence_policies
  USING (school_id = current_setting('app.current_school_id', true))
  WITH CHECK (school_id = current_setting('app.current_school_id', true));
GRANT SELECT, INSERT, UPDATE ON presence_policies TO app_user;

ALTER TABLE presence_stations ENABLE ROW LEVEL SECURITY;
ALTER TABLE presence_stations FORCE ROW LEVEL SECURITY;
CREATE POLICY presence_stations_tenant ON presence_stations
  USING (school_id = current_setting('app.current_school_id', true))
  WITH CHECK (school_id = current_setting('app.current_school_id', true));
GRANT SELECT, INSERT, UPDATE ON presence_stations TO app_user;

ALTER TABLE presence_days ENABLE ROW LEVEL SECURITY;
ALTER TABLE presence_days FORCE ROW LEVEL SECURITY;
CREATE POLICY presence_days_tenant ON presence_days
  USING (school_id = current_setting('app.current_school_id', true))
  WITH CHECK (school_id = current_setting('app.current_school_id', true));
GRANT SELECT, INSERT, UPDATE ON presence_days TO app_user;

ALTER TABLE presence_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE presence_events FORCE ROW LEVEL SECURITY;
CREATE POLICY presence_events_read ON presence_events FOR SELECT
  USING (school_id = current_setting('app.current_school_id', true));
CREATE POLICY presence_events_append ON presence_events FOR INSERT
  WITH CHECK (school_id = current_setting('app.current_school_id', true));
REVOKE UPDATE, DELETE, TRUNCATE ON presence_events FROM PUBLIC, app_user;
GRANT SELECT, INSERT ON presence_events TO app_user;
GRANT USAGE ON SEQUENCE presence_events_ordinal_seq TO app_user;

-- The existing privileged tenant-purge transaction marks deletion_started_at
-- before deleting provider-independent school rows. Normal operation stays append-only.
CREATE POLICY presence_events_tenant_purge ON presence_events FOR DELETE
  USING (school_id = current_setting('app.current_school_id', true)
    AND EXISTS (SELECT 1 FROM schools WHERE id = school_id AND deletion_started_at IS NOT NULL));
GRANT DELETE ON presence_events TO app_user;

CREATE POLICY presence_days_tenant_purge ON presence_days AS RESTRICTIVE FOR DELETE
  USING (EXISTS (SELECT 1 FROM schools WHERE id = school_id AND deletion_started_at IS NOT NULL));
CREATE POLICY presence_stations_tenant_purge ON presence_stations AS RESTRICTIVE FOR DELETE
  USING (EXISTS (SELECT 1 FROM schools WHERE id = school_id AND deletion_started_at IS NOT NULL));
CREATE POLICY presence_policies_tenant_purge ON presence_policies AS RESTRICTIVE FOR DELETE
  USING (EXISTS (SELECT 1 FROM schools WHERE id = school_id AND deletion_started_at IS NOT NULL));
GRANT DELETE ON presence_days, presence_stations, presence_policies TO app_user;
