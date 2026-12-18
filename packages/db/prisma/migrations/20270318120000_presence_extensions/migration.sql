-- AlterTable
ALTER TABLE "presence_days" ADD COLUMN     "departure_grace_minutes" INTEGER,
ADD COLUMN     "shift_close_until" TIMESTAMP(3),
ADD COLUMN     "shift_end" TIMESTAMP(3);

-- CreateTable
CREATE TABLE "presence_extensions" (
    "school_id" TEXT NOT NULL,
    "offline" BOOLEAN NOT NULL DEFAULT false,
    "mobile" BOOLEAN NOT NULL DEFAULT false,
    "schedules" BOOLEAN NOT NULL DEFAULT false,
    "notifications" BOOLEAN NOT NULL DEFAULT false,

    CONSTRAINT "presence_extensions_pkey" PRIMARY KEY ("school_id")
);

-- CreateTable
CREATE TABLE "presence_devices" (
    "school_id" TEXT NOT NULL,
    "id" TEXT NOT NULL,
    "station_id" TEXT NOT NULL,
    "operator_id" TEXT NOT NULL,
    "label" TEXT NOT NULL,
    "key_hash" TEXT NOT NULL,
    "revoked_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "presence_devices_pkey" PRIMARY KEY ("school_id","id")
);

-- CreateTable
CREATE TABLE "presence_device_grants" (
    "school_id" TEXT NOT NULL,
    "id" TEXT NOT NULL,
    "device_id" TEXT NOT NULL,
    "session_id" TEXT NOT NULL,
    "direction" TEXT NOT NULL,
    "starts_at" TIMESTAMP(3) NOT NULL,
    "expires_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "presence_device_grants_pkey" PRIMARY KEY ("school_id","id")
);

-- CreateTable
CREATE TABLE "presence_offline_items" (
    "school_id" TEXT NOT NULL,
    "id" TEXT NOT NULL,
    "grant_id" TEXT NOT NULL,
    "fingerprint" TEXT NOT NULL,
    "card_id" TEXT,
    "direction" TEXT NOT NULL,
    "captured_at" TIMESTAMP(3) NOT NULL,
    "received_at" TIMESTAMP(3) NOT NULL,
    "status" TEXT NOT NULL,
    "reason" TEXT NOT NULL,
    "reviewer_id" TEXT,
    "reviewed_at" TIMESTAMP(3),
    "decision_reason" TEXT,

    CONSTRAINT "presence_offline_items_pkey" PRIMARY KEY ("school_id","id")
);

-- CreateTable
CREATE TABLE "presence_mobile_credentials" (
    "school_id" TEXT NOT NULL,
    "token_hash" TEXT NOT NULL,
    "user_id" TEXT NOT NULL,
    "session_id" TEXT NOT NULL,
    "card_id" TEXT NOT NULL,
    "expires_at" TIMESTAMP(3) NOT NULL,
    "consumed_by" TEXT,

    CONSTRAINT "presence_mobile_credentials_pkey" PRIMARY KEY ("school_id","token_hash")
);

-- CreateTable
CREATE TABLE "presence_schedules" (
    "school_id" TEXT NOT NULL,
    "id" TEXT NOT NULL,
    "staff_id" TEXT,
    "role_id" TEXT,
    "priority" INTEGER NOT NULL,
    "weekdays" INTEGER[],
    "start_minute" INTEGER NOT NULL,
    "duration_minutes" INTEGER NOT NULL,
    "grace_minutes" INTEGER NOT NULL,
    "departure_grace_minutes" INTEGER NOT NULL,
    "enabled" BOOLEAN NOT NULL DEFAULT true,

    CONSTRAINT "presence_schedules_pkey" PRIMARY KEY ("school_id","id")
);

-- CreateTable
CREATE TABLE "presence_calendar_overrides" (
    "school_id" TEXT NOT NULL,
    "day" DATE NOT NULL,
    "working" BOOLEAN NOT NULL,
    "reason" TEXT NOT NULL,

    CONSTRAINT "presence_calendar_overrides_pkey" PRIMARY KEY ("school_id","day")
);

-- CreateIndex
CREATE INDEX "presence_device_grants_school_id_device_id_expires_at_idx" ON "presence_device_grants"("school_id", "device_id", "expires_at");

-- CreateIndex
CREATE INDEX "presence_offline_items_school_id_status_received_at_id_idx" ON "presence_offline_items"("school_id", "status", "received_at", "id");

-- CreateIndex
CREATE INDEX "presence_mobile_credentials_school_id_user_id_expires_at_idx" ON "presence_mobile_credentials"("school_id", "user_id", "expires_at");

-- CreateIndex
CREATE INDEX "presence_schedules_school_id_enabled_staff_id_idx" ON "presence_schedules"("school_id", "enabled", "staff_id");

-- AddForeignKey
ALTER TABLE "presence_device_grants" ADD CONSTRAINT "presence_device_grants_school_id_device_id_fkey" FOREIGN KEY ("school_id", "device_id") REFERENCES "presence_devices"("school_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "presence_offline_items" ADD CONSTRAINT "presence_offline_items_school_id_grant_id_fkey" FOREIGN KEY ("school_id", "grant_id") REFERENCES "presence_device_grants"("school_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;


ALTER TABLE presence_offline_items ADD CONSTRAINT presence_offline_status CHECK (status IN ('REVIEW', 'REJECTED', 'ACCEPTED'));
ALTER TABLE presence_schedules ADD CONSTRAINT presence_schedule_bounds CHECK (
  num_nonnulls(staff_id, role_id) <= 1 AND duration_minutes BETWEEN 30 AND 960
  AND start_minute BETWEEN 0 AND 1439 AND weekdays IS NOT NULL AND weekdays <@ ARRAY[1,2,3,4,5,6,7]
  AND grace_minutes BETWEEN 0 AND 120 AND grace_minutes < duration_minutes AND departure_grace_minutes BETWEEN 0 AND 120
);
ALTER TABLE presence_device_grants ADD CONSTRAINT presence_grant_bounds CHECK (
  expires_at > starts_at AND expires_at <= starts_at + interval '8 hours'
);

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['presence_extensions','presence_devices','presence_device_grants','presence_offline_items',
    'presence_mobile_credentials','presence_schedules','presence_calendar_overrides'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY scoped ON %I USING (school_id = current_setting(''app.current_school_id'', true)) WITH CHECK (school_id = current_setting(''app.current_school_id'', true))', t);
    EXECUTE format('CREATE POLICY tenant_purge ON %I AS RESTRICTIVE FOR DELETE USING (EXISTS (SELECT 1 FROM schools WHERE id = school_id AND deletion_started_at IS NOT NULL))', t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON %I TO app_user', t);
  END LOOP;
END $$;

ALTER TABLE presence_devices ADD CONSTRAINT presence_devices_station_fk
  FOREIGN KEY (school_id, station_id) REFERENCES presence_stations(school_id, id) ON DELETE RESTRICT;
DROP POLICY tenant_purge ON presence_mobile_credentials;
CREATE POLICY tenant_purge_or_expire ON presence_mobile_credentials AS RESTRICTIVE FOR DELETE
  USING (expires_at < CURRENT_TIMESTAMP - interval '48 hours'
    OR EXISTS (SELECT 1 FROM schools WHERE id = school_id AND deletion_started_at IS NOT NULL));

REVOKE UPDATE ON presence_offline_items FROM PUBLIC, app_user;
GRANT UPDATE (status, reviewer_id, reviewed_at, decision_reason) ON presence_offline_items TO app_user;
CREATE FUNCTION presence_finalize_offline_item() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.status <> 'REVIEW' OR NEW.status NOT IN ('ACCEPTED', 'REJECTED')
    OR NEW.reviewer_id IS NULL OR NEW.reviewed_at IS NULL OR NEW.decision_reason IS NULL THEN
    RAISE EXCEPTION 'Invalid offline attendance disposition' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER presence_offline_finalization BEFORE UPDATE ON presence_offline_items
  FOR EACH ROW EXECUTE FUNCTION presence_finalize_offline_item();
