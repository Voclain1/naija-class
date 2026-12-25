-- HR Phase 2: leave types/requests, dated lesson cover, leave permissions.
CREATE TYPE "HrLeaveRequestStatus" AS ENUM ('PENDING','APPROVED','REJECTED','CANCELLED');
CREATE TABLE "hr_leave_types" ("id" TEXT NOT NULL,"school_id" TEXT NOT NULL,"name" TEXT NOT NULL,"code" TEXT NOT NULL,"days_per_year" INTEGER NOT NULL,"paid" BOOLEAN NOT NULL DEFAULT true,"carry_over_cap_days" INTEGER NOT NULL DEFAULT 0,"is_active" BOOLEAN NOT NULL DEFAULT true,"created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,"updated_at" TIMESTAMP(3) NOT NULL,CONSTRAINT "hr_leave_types_pkey" PRIMARY KEY ("id"));
CREATE UNIQUE INDEX "hr_leave_types_school_id_code_key" ON "hr_leave_types"("school_id","code");
CREATE INDEX "hr_leave_types_school_id_is_active_idx" ON "hr_leave_types"("school_id","is_active");
CREATE TABLE "hr_leave_requests" ("id" TEXT NOT NULL,"school_id" TEXT NOT NULL,"employee_id" TEXT NOT NULL,"leave_type_id" TEXT NOT NULL,"start_date" DATE NOT NULL,"end_date" DATE NOT NULL,"days" INTEGER NOT NULL,"status" "HrLeaveRequestStatus" NOT NULL DEFAULT 'PENDING',"reason" TEXT,"decision_note" TEXT,"decided_by" TEXT,"decided_at" TIMESTAMP(3),"idempotency_key" TEXT,"created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,"updated_at" TIMESTAMP(3) NOT NULL,CONSTRAINT "hr_leave_requests_pkey" PRIMARY KEY ("id"));
CREATE UNIQUE INDEX "hr_leave_requests_school_id_idempotency_key_key" ON "hr_leave_requests"("school_id","idempotency_key");
CREATE INDEX "hr_leave_requests_school_id_status_start_date_idx" ON "hr_leave_requests"("school_id","status","start_date");
CREATE INDEX "hr_leave_requests_school_id_employee_id_status_idx" ON "hr_leave_requests"("school_id","employee_id","status");
ALTER TABLE "hr_leave_requests" ADD CONSTRAINT "hr_leave_requests_employee_id_fkey" FOREIGN KEY ("employee_id") REFERENCES "hr_employees"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "hr_leave_requests" ADD CONSTRAINT "hr_leave_requests_leave_type_id_fkey" FOREIGN KEY ("leave_type_id") REFERENCES "hr_leave_types"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
CREATE TABLE "hr_cover_assignments" ("id" TEXT NOT NULL,"school_id" TEXT NOT NULL,"date" DATE NOT NULL,"timetable_entry_id" TEXT NOT NULL,"absent_employee_id" TEXT NOT NULL,"cover_employee_id" TEXT NOT NULL,"leave_request_id" TEXT,"note" TEXT,"created_by" TEXT NOT NULL,"created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,"updated_at" TIMESTAMP(3) NOT NULL,CONSTRAINT "hr_cover_assignments_pkey" PRIMARY KEY ("id"));
CREATE UNIQUE INDEX "hr_cover_assignments_school_id_timetable_entry_id_date_key" ON "hr_cover_assignments"("school_id","timetable_entry_id","date");
CREATE INDEX "hr_cover_assignments_school_id_date_idx" ON "hr_cover_assignments"("school_id","date");
CREATE INDEX "hr_cover_assignments_school_id_cover_employee_id_date_idx" ON "hr_cover_assignments"("school_id","cover_employee_id","date");
ALTER TABLE "hr_cover_assignments" ADD CONSTRAINT "hr_cover_assignments_absent_employee_id_fkey" FOREIGN KEY ("absent_employee_id") REFERENCES "hr_employees"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "hr_cover_assignments" ADD CONSTRAINT "hr_cover_assignments_cover_employee_id_fkey" FOREIGN KEY ("cover_employee_id") REFERENCES "hr_employees"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "hr_cover_assignments" ADD CONSTRAINT "hr_cover_assignments_leave_request_id_fkey" FOREIGN KEY ("leave_request_id") REFERENCES "hr_leave_requests"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "hr_leave_types" ENABLE ROW LEVEL SECURITY; ALTER TABLE "hr_leave_types" FORCE ROW LEVEL SECURITY;
CREATE POLICY "tenant_isolation" ON "hr_leave_types" USING ("school_id" = current_setting('app.current_school_id', true)) WITH CHECK ("school_id" = current_setting('app.current_school_id', true));
ALTER TABLE "hr_leave_requests" ENABLE ROW LEVEL SECURITY; ALTER TABLE "hr_leave_requests" FORCE ROW LEVEL SECURITY;
CREATE POLICY "tenant_isolation" ON "hr_leave_requests" USING ("school_id" = current_setting('app.current_school_id', true)) WITH CHECK ("school_id" = current_setting('app.current_school_id', true));
ALTER TABLE "hr_cover_assignments" ENABLE ROW LEVEL SECURITY; ALTER TABLE "hr_cover_assignments" FORCE ROW LEVEL SECURITY;
CREATE POLICY "tenant_isolation" ON "hr_cover_assignments" USING ("school_id" = current_setting('app.current_school_id', true)) WITH CHECK ("school_id" = current_setting('app.current_school_id', true));
-- Permission grants for existing databases, in sync with permissions.ts/system-roles.ts.
UPDATE "roles" SET "permissions" = "permissions" || '["hr.leave.request"]'::jsonb WHERE "school_id" IS NULL AND "is_system" = true AND "key" IN ('admin','teacher','bursar','health_officer','librarian','storekeeper','house_master','admission_officer','principal','head_teacher','vice_principal','assistant_head_teacher','hod_coordinator','exam_officer','guidance_counsellor','secretary','inbox_officer') AND NOT ("permissions" @> '["hr.leave.request"]'::jsonb);
UPDATE "roles" SET "permissions" = "permissions" || '["hr.leave.approve"]'::jsonb WHERE "school_id" IS NULL AND "is_system" = true AND "key" IN ('admin','principal','head_teacher','vice_principal','assistant_head_teacher') AND NOT ("permissions" @> '["hr.leave.approve"]'::jsonb);
