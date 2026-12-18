"use client";

import { CoreWorkspaceHeading } from "@/components/core-workspaces/heading";

import { RoleQueueHome } from "@/components/admin/role-queue-home";
import { AdmissionsList } from "@/components/admissions/admissions-list";

// Phase 9 / CP7.1 — applicants, apart from students until admitted
// (docs/modules/phase-9.md §16.8).
export default function AdmissionsPage() {
  return (
    <div className="schoolkit-workspace mx-auto min-w-0 max-w-7xl space-y-6">
      <CoreWorkspaceHeading
        title="Admissions"
        subtitle="Review applications from your online form. Applicants become students when you admit them."
      />
      <RoleQueueHome />
      <AdmissionsList basePath="/admissions" />
    </div>
  );
}
