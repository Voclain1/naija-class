"use client";

import { ArrowLeft, Pencil, UserPlus } from "lucide-react";
import Link from "next/link";
import { useParams } from "next/navigation";
import { useCallback, useEffect, useState } from "react";

import type { StaffDetailDto } from "@school-kit/types";

import { BooksOutField } from "@/components/library/books-out";
import { PhotoField } from "@/components/photos/photo-field";
import { BvnSection } from "@/components/staff/bvn-section";
import { SalarySection } from "@/components/staff/salary-section";
import { TeacherAssignmentsSection } from "@/components/staff/teacher-assignments-section";
import { StaffAvatar } from "@/components/staff/staff-avatar";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { usePhotoUrls } from "@/lib/photos/use-photo-urls";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { ApiError } from "@/lib/api-client";
import { hasPermission } from "@/lib/auth/has-permission";
import { useAuth } from "@/lib/auth/use-auth";
import { getManagedStaff } from "@/lib/staff/staff-management-api";
import { StaffAccessActions } from "@/components/staff/staff-operation-dialog";
import { StaffActivity } from "@/components/staff/staff-activity";
import { StaffProfileEditor, employmentLabels } from "@/components/staff/staff-profile-editor";

function formatDate(value: string | Date | null | undefined): string {
  if (!value) return "—";
  const d = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(d.getTime())) return "—";
  return d.toLocaleDateString(undefined, {
    year: "numeric",
    month: "short",
    day: "numeric",
  });
}

export default function StaffDetailPage() {
  const params = useParams<{ userId: string }>();
  const userId = params.userId;

  const [user, setUser] = useState<StaffDetailDto | null>(null);
  const [notFound, setNotFound] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const { permissions } = useAuth();
  const photoUrls = usePhotoUrls("staff", user?.hasPhoto ? [user.id] : []);
  const canReadProfile = hasPermission(permissions, "teacher-profile.read");
  const canReadClasses = hasPermission(permissions, "class-arm.read");

  const load = useCallback(async () => {
    setError(null);
    setNotFound(false);
    try {
      setUser(await getManagedStaff(userId));
    } catch (cause) {
      if (cause instanceof ApiError && cause.status === 404) setNotFound(true);
      else setError(cause instanceof ApiError ? cause.message : "Could not load this staff member.");
    } finally {
      setLoading(false);
    }
  }, [userId]);

  useEffect(() => {
    setLoading(true);
    void load();
  }, [load]);

  function onUpdated(updated: StaffDetailDto) {
    setUser(updated);
    void load();
  }

  if (loading) {
    return (
      <div role="status" className="mx-auto w-full max-w-5xl space-y-4">
        <span className="sr-only">Loading staff profile</span>
        <div aria-hidden className="h-28 rounded-xl bg-muted motion-safe:animate-pulse" />
        <div aria-hidden className="h-44 rounded-xl bg-muted motion-safe:animate-pulse" />
      </div>
    );
  }

  if (notFound) {
    return (
      <div className="mx-auto flex w-full max-w-3xl flex-col gap-4">
        <div className="rounded-md border border-amber-300 bg-amber-50 p-4 text-sm">
          We couldn&apos;t find that staff member. They may have been removed,
          or the invitation hasn&apos;t been accepted yet.
        </div>
        <Button asChild variant="outline">
          <Link href="/staff">
            <ArrowLeft className="h-4 w-4" />
            Back to staff
          </Link>
        </Button>
      </div>
    );
  }

  if (error || !user) {
    return (
      <div className="mx-auto flex w-full max-w-3xl flex-col gap-4">
        <div className="rounded-md border border-destructive/40 bg-destructive/5 p-4 text-sm text-destructive">
          <p role="alert">{error ?? "Could not load this staff member."}</p>
          <Button className="mt-3" variant="outline" onClick={() => void load()}>Try again</Button>
        </div>
        <Button asChild variant="outline">
          <Link href="/staff">
            <ArrowLeft className="h-4 w-4" />
            Back to staff
          </Link>
        </Button>
      </div>
    );
  }

  const name = user.displayName;
  const profile = user.professionalProfile;
  const classArms = user.academic.classTeacherArms;
  const canEditProfile = user.capabilities.updateProfile.allowed && (profile
    ? hasPermission(permissions, "teacher-profile.update")
    : user.roles.some((role) => role.key === "teacher") && hasPermission(permissions, "teacher-profile.create"));
  const status = { ACTIVE: "Active", SUSPENDED: "Suspended", ENDED: "Employment ended", ARCHIVED: "Archived" }[user.lifecycleState];
  const canReadAssignments = hasPermission(permissions, "teacher-assignment.read");

  return (
    <div className="schoolkit-workspace mx-auto flex w-full min-w-0 max-w-5xl flex-col gap-5">
      <Link href="/staff" className="inline-flex w-fit items-center gap-1 text-sm text-muted-foreground underline-offset-2 hover:underline">
        <ArrowLeft className="h-4 w-4" />
        Back to staff
      </Link>

      <header className="flex flex-col gap-4 rounded-xl border bg-card p-4 sm:flex-row sm:items-start sm:justify-between sm:p-6">
        <div className="flex min-w-0 items-start gap-3">
          <StaffAvatar name={name} url={photoUrls[userId]} large />
          <div className="min-w-0">
            <h1 className="break-words font-serif text-2xl font-medium tracking-tight">{name}</h1>
            {profile && <p className="break-words text-sm text-muted-foreground">{profile.staffNumber}{profile.specialty ? ` · ${profile.specialty}` : ""}</p>}
            <div className="mt-2 flex flex-wrap items-center gap-2">
              <Badge variant={user.access.isActive ? "success" : "muted"}>{status}</Badge>
              {user.roles.map((role) => <Badge key={role.key} variant="muted">{role.name}</Badge>)}
            </div>
          </div>
        </div>
        <div className="flex flex-wrap gap-2">
        {user.capabilities.updateProfile.allowed && <StaffProfileEditor staff={user} onUpdated={onUpdated} onAuthorityChanged={() => void load()} />}
        {canEditProfile && (
          <Button asChild variant="outline" className="w-fit">
            <Link href={`/staff/${userId}/edit`}>
              {profile ? <Pencil className="h-4 w-4" /> : <UserPlus className="h-4 w-4" />}
              {profile ? "Edit profile" : "Create profile"}
            </Link>
          </Button>
        )}
        </div>
      </header>

      <Tabs defaultValue="overview">
        <TabsList aria-label="Staff profile sections" className="max-w-full">
          <TabsTrigger value="overview">Overview</TabsTrigger>
          <TabsTrigger value="access">Roles and access</TabsTrigger>
          {(canReadClasses || canReadAssignments) && <TabsTrigger value="assignments">Classes and subjects</TabsTrigger>}
          <TabsTrigger value="employment">Employment</TabsTrigger>
          <TabsTrigger value="security">Security</TabsTrigger>
          {user.capabilities.viewActivity.allowed && <TabsTrigger value="activity">Activity</TabsTrigger>}
        </TabsList>
        <TabsContent value="overview" className="space-y-5">
          <section className="space-y-3">
            <h2 className="font-semibold">Contact details</h2>
            <dl className="grid gap-3 rounded-xl border bg-card p-4 sm:grid-cols-2">
              <Field label="Email" value={user.email} />
              <Field label="Phone" value={user.phone} />
            </dl>
          </section>

          <section className="space-y-3">
            <h2 className="font-semibold">Passport photo</h2>
            <div className="rounded-xl border bg-card p-4">
              <PhotoField
                kind="staff"
                id={userId}
                name={name}
                hasPhoto={user.hasPhoto}
                canEdit={hasPermission(permissions, "user.update")}
                onChange={(hasPhoto) => setUser((previous) => previous ? { ...previous, hasPhoto } : previous)}
              />
            </div>
          </section>

          <dl className="grid grid-cols-1 gap-x-6 gap-y-3 rounded-md border bg-card p-4 empty:hidden sm:grid-cols-2">
            <BooksOutField kind="STAFF" id={userId} />
          </dl>
        </TabsContent>

        <TabsContent value="access" className="space-y-3">
          <h2 id="staff-access-heading" tabIndex={-1} className="font-semibold">System access roles</h2>
          <div className="space-y-3 rounded-xl border bg-card p-4">
            <p className="text-sm text-muted-foreground">These roles govern access to SchoolKit. Class-teacher and subject-teacher appointments appear under Classes and subjects.</p>
            <p className="text-sm font-medium">{user.roles.map((role) => role.name).join(", ") || "No roles assigned"}</p>
            <StaffAccessActions staff={user} onUpdated={onUpdated} onAuthorityChanged={() => void load()} />
            <details className="text-sm">
              <summary className="cursor-pointer font-medium">Effective permissions</summary>
              <p className="mt-2 break-words text-muted-foreground">
                {user.effectivePermissions.includes("*") ? "All school permissions" : user.effectivePermissions.join(", ") || "No effective permissions"}
              </p>
            </details>
          </div>
        </TabsContent>

        <TabsContent value="employment" className="space-y-5">
          <section className="space-y-3">
            <h2 className="font-semibold">Employment details</h2>
            <dl className="grid gap-3 rounded-xl border bg-card p-4 sm:grid-cols-2">
              <Field label="Job title" value={user.jobTitle} />
              <Field label="Department" value={user.department} />
              <Field label="Employment type" value={user.employment.type && employmentLabels[user.employment.type]} />
              <Field label="Start date" value={user.employment.startDate} />
              <Field label="Employment status" value={user.employment.status === "ACTIVE" ? "Active" : "Ended"} />
              {user.employment.endDate && <Field label="End date" value={user.employment.endDate} />}
            </dl>
          </section>
          {canReadProfile && <section className="space-y-3">
            <h2 className="font-semibold">Teacher profile</h2>
            {profile ? (
              <dl className="grid gap-x-6 gap-y-3 rounded-xl border bg-card p-4 sm:grid-cols-2">
                <Field label="Staff number" value={profile.staffNumber} />
                <Field label="Specialty" value={profile.specialty} />
                <Field label="Qualifications" value={profile.qualifications} span />
                <Field label="NUT number" value={profile.nutNumber} />
                <Field label="Joined" value={formatDate(profile.joinedAt)} />
              </dl>
            ) : (
              <p className="rounded-xl border bg-card p-4 text-sm text-muted-foreground">No teacher profile is on file.</p>
            )}
          </section>}
          <BvnSection mode="other" userId={userId} />
          <SalarySection userId={userId} />
        </TabsContent>

        <TabsContent value="assignments" className="space-y-5">
          {canReadClasses && (
            <section className="space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h2 className="font-semibold">Class-teacher appointments</h2>
                {hasPermission(permissions, "class-arm.update") && (
                  <Button asChild size="sm" variant="outline">
                    <Link href="/settings/academic">Manage class arms</Link>
                  </Button>
                )}
              </div>
              {classArms.length === 0 ? (
                <p className="rounded-xl border bg-card p-4 text-sm text-muted-foreground">No class-teacher appointments.</p>
              ) : (
                <ul className="divide-y rounded-xl border bg-card">
                  {classArms.map((arm) => (
                    <li key={arm.armId} className="flex flex-wrap items-center justify-between gap-2 px-4 py-3 text-sm">
                      <span className="break-words font-medium">{arm.armName}</span>
                      <span className="break-all text-xs text-muted-foreground">{arm.levelName}</span>
                    </li>
                  ))}
                </ul>
              )}
            </section>
          )}
          {canReadAssignments && (
            <TeacherAssignmentsSection
              teacherId={userId}
              canCreate={user.access.isActive && user.roles.some((role) => role.key === "teacher") && hasPermission(permissions, "teacher-assignment.create")}
              canRemove={hasPermission(permissions, "teacher-assignment.delete")}
            />
          )}
        </TabsContent>
        <TabsContent value="security" className="space-y-3">
          <h2 className="font-semibold">Account security</h2>
          <dl className="grid gap-x-6 gap-y-3 rounded-xl border bg-card p-4 sm:grid-cols-2">
            <Field label="Account status" value={status} />
            <Field label="Last sign-in" value={user.lastLoginAt ? formatDate(user.lastLoginAt) : "No sign-in recorded"} />
            {user.email && <Field label="Email verification" value={user.emailVerified ? "Verified" : "Unverified"} />}
            {user.phone && <Field label="Phone verification" value={user.phoneVerified ? "Verified" : "Unverified"} />}
            <Field label="Active sessions" value={String(user.access.activeSessionCount)} />
            {user.access.suspensionReason && <Field label="Suspension reason" value={user.access.suspensionReason} />}
          </dl>
        </TabsContent>
        {user.capabilities.viewActivity.allowed && <TabsContent value="activity"><StaffActivity staffId={userId} /></TabsContent>}
      </Tabs>
    </div>
  );
}

function Field({
  label,
  value,
  span,
}: {
  label: string;
  value: string | null | undefined;
  span?: boolean;
}) {
  return (
    <div className={`flex flex-col gap-0.5 ${span ? "sm:col-span-2" : ""}`}>
      <dt className="text-xs uppercase tracking-wide text-muted-foreground">
        {label}
      </dt>
      <dd className="break-words text-sm">{value || "—"}</dd>
    </div>
  );
}
