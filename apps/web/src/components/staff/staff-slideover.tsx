"use client";

// Staff slideover (wave 6): a read-only look at one staff member over the
// directory, without losing its search, filters or scroll place. One
// record is lazy-loaded from GET /staff/:id, the same server-gated read
// as the full profile. Deliberately excluded, even where a response
// could carry related facts: BVN, salary, bank details, activity /
// last-login, session and access internals, effective permissions, and
// every mutation (roles, suspend, reactivate, sessions) — those stay on
// the full profile, linked from the footer. The StaffDetailDto itself
// carries no BVN, salary or bank field; nothing here asks for one.

import { Loader2 } from "lucide-react";
import Link from "next/link";
import { useCallback, useEffect, useRef, useState } from "react";

import type {
  EmploymentType,
  StaffDetailDto,
  StaffLifecycleState,
} from "@school-kit/types";

import { DetailSlideover } from "@/components/shared/detail-slideover";
import { InlineAlert } from "@/components/shared/inline-alert";
import { StaffAvatar } from "@/components/staff/staff-avatar";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { ApiError } from "@/lib/api-client";
import { formatDisplayDate } from "@/lib/dates/format-date";
import { usePhotoUrls } from "@/lib/photos/use-photo-urls";
import { adjacentId, positionLabel } from "@/lib/slideover/detail-slideover";
import { getManagedStaff } from "@/lib/staff/staff-management-api";

const LIFECYCLE_LABEL: Record<StaffLifecycleState, string> = {
  ACTIVE: "Active",
  SUSPENDED: "Suspended",
  ENDED: "Employment ended",
  ARCHIVED: "Archived",
};

const EMPLOYMENT_LABEL: Record<EmploymentType, string> = {
  FULL_TIME: "Full time",
  PART_TIME: "Part time",
  CONTRACT: "Contract",
  VOLUNTEER: "Volunteer",
};

export function StaffSlideover({
  staffId,
  ids,
  onClose,
  onStep,
}: {
  staffId: string;
  /** User ids in the current filtered directory, for Prev/Next. */
  ids: readonly string[];
  onClose: () => void;
  onStep: (id: string) => void;
}) {
  const [staff, setStaff] = useState<StaffDetailDto | null>(null);
  const [error, setError] = useState<string | null>(null);
  const photos = usePhotoUrls("staff", staff?.hasPhoto ? [staff.id] : []);
  // Stale-response guard, as in the student slideover: only the latest
  // request may paint, and the previous person is cleared on step.
  const loadSeq = useRef(0);

  const load = useCallback(async () => {
    const seq = ++loadSeq.current;
    setError(null);
    try {
      const detail = await getManagedStaff(staffId);
      if (loadSeq.current !== seq || detail.id !== staffId) return;
      setStaff(detail);
    } catch (e) {
      if (loadSeq.current !== seq) return;
      setStaff(null);
      setError(
        e instanceof ApiError
          ? e.status === 404
            ? "This staff member could not be found."
            : e.message
          : "Could not load this staff member. Try again.",
      );
    }
  }, [staffId]);

  useEffect(() => {
    setStaff(null);
    void load();
  }, [load]);

  const current = staff && staff.id === staffId ? staff : null;
  const prev = adjacentId(ids, staffId, -1);
  const next = adjacentId(ids, staffId, 1);
  const roleLabel =
    current && current.roles.length > 0
      ? current.roles.map((r) => r.name).join(", ")
      : null;

  return (
    <DetailSlideover
      label="Staff detail"
      eyebrow="Staff member"
      title={
        current ? (
          <span className="flex items-center gap-3">
            <StaffAvatar name={current.displayName} url={photos[current.id]} large />
            <span className="min-w-0 break-words">{current.displayName}</span>
          </span>
        ) : (
          "Staff member"
        )
      }
      subtitle={
        current
          ? [current.jobTitle, current.department, roleLabel]
              .filter(Boolean)
              .join(" · ") || "No role recorded"
          : "Loading…"
      }
      status={
        current ? (
          <Badge
            variant={current.lifecycleState === "ACTIVE" ? "success" : "muted"}
          >
            {LIFECYCLE_LABEL[current.lifecycleState]}
          </Badge>
        ) : null
      }
      position={positionLabel(ids, staffId)}
      onPrev={prev ? () => onStep(prev) : null}
      onNext={next ? () => onStep(next) : null}
      prevLabel="Previous staff member"
      nextLabel="Next staff member"
      onClose={onClose}
      footer={
        <Button asChild className="w-full">
          <Link href={`/staff/${staffId}`}>Open full profile</Link>
        </Button>
      }
    >
      {error ? (
        <div className="space-y-3">
          <InlineAlert tone="destructive">{error}</InlineAlert>
          <Button type="button" variant="outline" onClick={() => void load()}>
            Try again
          </Button>
        </div>
      ) : !current ? (
        <p className="flex items-center gap-2 text-sm text-muted-foreground">
          <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />{" "}
          Loading staff member…
        </p>
      ) : (
        <div className="space-y-6 text-sm">
          <section aria-label="Staff facts">
            <dl className="grid grid-cols-2 gap-x-4 gap-y-3">
              <Fact label="Roles" value={roleLabel ?? "—"} />
              {current.jobTitle ? (
                <Fact label="Job title" value={current.jobTitle} />
              ) : null}
              {current.department ? (
                <Fact label="Department" value={current.department} />
              ) : null}
              {current.staffNumber ? (
                <Fact label="Staff ID" value={current.staffNumber} />
              ) : null}
              {current.employment.type ?? current.employmentType ? (
                <Fact
                  label="Employment"
                  value={
                    EMPLOYMENT_LABEL[
                      (current.employment.type ?? current.employmentType)!
                    ]
                  }
                />
              ) : null}
              {current.employment.startDate ? (
                <Fact
                  label="Started"
                  value={formatDisplayDate(current.employment.startDate)}
                />
              ) : current.professionalProfile?.joinedAt ? (
                <Fact
                  label="Joined"
                  value={formatDisplayDate(
                    current.professionalProfile.joinedAt,
                  )}
                />
              ) : null}
              {current.email ? (
                <Fact
                  label="Email"
                  value={
                    <a
                      href={`mailto:${current.email}`}
                      className="break-all text-primary hover:underline"
                    >
                      {current.email}
                    </a>
                  }
                />
              ) : null}
              {current.phone ? (
                <Fact
                  label="Phone"
                  value={
                    <a
                      href={`tel:${current.phone}`}
                      className="text-primary hover:underline"
                    >
                      {current.phone}
                    </a>
                  }
                />
              ) : null}
            </dl>
          </section>

          <section aria-label="Classes" className="space-y-2">
            <h3 className="font-semibold">Classes</h3>
            {current.academic.classTeacherArms.length > 0 ? (
              <ul className="space-y-2">
                {current.academic.classTeacherArms.map((arm) => (
                  <li key={arm.armId} className="rounded-md border p-3">
                    <span className="break-words font-medium">
                      {arm.levelName} {arm.armName}
                    </span>
                    <span className="text-muted-foreground">
                      {" "}
                      · class teacher
                    </span>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="text-muted-foreground">
                Not a class teacher for any class.
              </p>
            )}
            <p className="text-muted-foreground">
              {current.academic.activeTeachingAssignmentCount} active
              teaching assignment
              {current.academic.activeTeachingAssignmentCount === 1
                ? ""
                : "s"}
              .
            </p>
          </section>

          {current.professionalProfile &&
          (current.professionalProfile.qualifications ||
            current.professionalProfile.specialty) ? (
            <section aria-label="Professional profile" className="space-y-2">
              <h3 className="font-semibold">Professional profile</h3>
              <dl className="grid grid-cols-2 gap-x-4 gap-y-3">
                {current.professionalProfile.qualifications ? (
                  <Fact
                    label="Qualifications"
                    value={current.professionalProfile.qualifications}
                  />
                ) : null}
                {current.professionalProfile.specialty ? (
                  <Fact
                    label="Specialty"
                    value={current.professionalProfile.specialty}
                  />
                ) : null}
              </dl>
            </section>
          ) : null}

          <p className="rounded-md bg-muted p-3 text-muted-foreground">
            Read-only here. Roles and account changes are on the full
            profile.
          </p>
        </div>
      )}
    </DetailSlideover>
  );
}

function Fact({
  label,
  value,
}: {
  label: string;
  value: React.ReactNode;
}) {
  return (
    <div className="min-w-0">
      <dt className="text-xs uppercase tracking-wide text-muted-foreground">
        {label}
      </dt>
      <dd className="break-words">{value}</dd>
    </div>
  );
}
