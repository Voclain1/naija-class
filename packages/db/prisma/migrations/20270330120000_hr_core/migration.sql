-- HR core Phase 1: departments, employee profiles, documents, onboarding.
CREATE TYPE "HrEmploymentType" AS ENUM ('FULL_TIME', 'PART_TIME', 'CONTRACT', 'NYSC', 'INTERN');
CREATE TYPE "HrEmployeeStatus" AS ENUM ('ONBOARDING', 'PROBATION', 'ACTIVE', 'ON_LEAVE', 'SUSPENDED', 'EXITED');
CREATE TYPE "HrDocumentType" AS ENUM ('CONTRACT', 'ID', 'CERTIFICATE', 'TAX', 'PENSION', 'BANK', 'OTHER');
CREATE TYPE "HrDocumentStatus" AS ENUM ('PENDING', 'RECEIVED', 'VERIFIED', 'REJECTED', 'EXPIRED');
CREATE TYPE "HrOnboardingTaskStatus" AS ENUM ('PENDING', 'IN_PROGRESS', 'DONE', 'SKIPPED');

CREATE TABLE "hr_departments" (
  "id" TEXT NOT NULL,
  "school_id" TEXT NOT NULL,
  "name" TEXT NOT NULL,
  "code" TEXT,
  "description" TEXT,
  "is_active" BOOLEAN NOT NULL DEFAULT true,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "hr_departments_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "hr_departments_school_id_name_key" ON "hr_departments" ("school_id", "name");
CREATE INDEX "hr_departments_school_id_is_active_idx" ON "hr_departments" ("school_id", "is_active");

CREATE TABLE "hr_employees" (
  "id" TEXT NOT NULL,
  "school_id" TEXT NOT NULL,
  "user_id" TEXT,
  "employee_number" TEXT,
  "first_name" TEXT NOT NULL,
  "last_name" TEXT NOT NULL,
  "email" TEXT,
  "phone" TEXT,
  "job_title" TEXT NOT NULL,
  "department_id" TEXT,
  "manager_id" TEXT,
  "employment_type" "HrEmploymentType" NOT NULL DEFAULT 'FULL_TIME',
  "status" "HrEmployeeStatus" NOT NULL DEFAULT 'ONBOARDING',
  "start_date" DATE NOT NULL,
  "probation_end_date" DATE,
  "probation_confirmed_at" TIMESTAMP(3),
  "exit_date" DATE,
  "emergency_contact_name" TEXT,
  "emergency_contact_phone" TEXT,
  "address" TEXT,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "hr_employees_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "hr_employees_school_id_email_key" ON "hr_employees" ("school_id", "email");
CREATE UNIQUE INDEX "hr_employees_school_id_employee_number_key" ON "hr_employees" ("school_id", "employee_number");
CREATE INDEX "hr_employees_school_id_status_idx" ON "hr_employees" ("school_id", "status");
CREATE INDEX "hr_employees_school_id_department_id_idx" ON "hr_employees" ("school_id", "department_id");
ALTER TABLE "hr_employees" ADD CONSTRAINT "hr_employees_department_id_fkey" FOREIGN KEY ("department_id") REFERENCES "hr_departments" ("id") ON DELETE SET NULL ON UPDATE CASCADE;

CREATE TABLE "hr_employee_documents" (
  "id" TEXT NOT NULL,
  "school_id" TEXT NOT NULL,
  "employee_id" TEXT NOT NULL,
  "type" "HrDocumentType" NOT NULL DEFAULT 'OTHER',
  "title" TEXT NOT NULL,
  "reference" TEXT,
  "status" "HrDocumentStatus" NOT NULL DEFAULT 'PENDING',
  "expires_at" DATE,
  "verified_at" TIMESTAMP(3),
  "notes" TEXT,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "hr_employee_documents_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "hr_employee_documents_school_id_employee_id_idx" ON "hr_employee_documents" ("school_id", "employee_id");
CREATE INDEX "hr_employee_documents_school_id_status_idx" ON "hr_employee_documents" ("school_id", "status");
ALTER TABLE "hr_employee_documents" ADD CONSTRAINT "hr_employee_documents_employee_id_fkey" FOREIGN KEY ("employee_id") REFERENCES "hr_employees" ("id") ON DELETE CASCADE ON UPDATE CASCADE;

CREATE TABLE "hr_onboarding_tasks" (
  "id" TEXT NOT NULL,
  "school_id" TEXT NOT NULL,
  "employee_id" TEXT NOT NULL,
  "title" TEXT NOT NULL,
  "description" TEXT,
  "status" "HrOnboardingTaskStatus" NOT NULL DEFAULT 'PENDING',
  "due_date" DATE,
  "completed_at" TIMESTAMP(3),
  "sort_order" INTEGER NOT NULL DEFAULT 0,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "hr_onboarding_tasks_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "hr_onboarding_tasks_school_id_employee_id_sort_order_idx" ON "hr_onboarding_tasks" ("school_id", "employee_id", "sort_order");
ALTER TABLE "hr_onboarding_tasks" ADD CONSTRAINT "hr_onboarding_tasks_employee_id_fkey" FOREIGN KEY ("employee_id") REFERENCES "hr_employees" ("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "hr_departments" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "hr_departments" FORCE ROW LEVEL SECURITY;
CREATE POLICY "tenant_isolation" ON "hr_departments"
  USING ("school_id" = current_setting('app.current_school_id', true))
  WITH CHECK ("school_id" = current_setting('app.current_school_id', true));

ALTER TABLE "hr_employees" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "hr_employees" FORCE ROW LEVEL SECURITY;
CREATE POLICY "tenant_isolation" ON "hr_employees"
  USING ("school_id" = current_setting('app.current_school_id', true))
  WITH CHECK ("school_id" = current_setting('app.current_school_id', true));

ALTER TABLE "hr_employee_documents" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "hr_employee_documents" FORCE ROW LEVEL SECURITY;
CREATE POLICY "tenant_isolation" ON "hr_employee_documents"
  USING ("school_id" = current_setting('app.current_school_id', true))
  WITH CHECK ("school_id" = current_setting('app.current_school_id', true));

ALTER TABLE "hr_onboarding_tasks" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "hr_onboarding_tasks" FORCE ROW LEVEL SECURITY;
CREATE POLICY "tenant_isolation" ON "hr_onboarding_tasks"
  USING ("school_id" = current_setting('app.current_school_id', true))
  WITH CHECK ("school_id" = current_setting('app.current_school_id', true));
