"use client";

// Students slideover (P1, wave 2): identity, class, guardian contact,
// attendance snapshot and fee position without losing the roster's
// filters or scroll place. One record is lazy-loaded on open — the detail
// from GET /students/:id (role-gated and exam-officer-minimised on the
// server) and the gated sections from GET /students/:id/slideover-summary
// (attendance, finance and the health link are each null for callers they
// do not open for; nothing here widens access). Full profile editing stays
// on the full page, linked from the footer.

import { Loader2 } from "lucide-react";
import Link from "next/link";
import { useCallback, useEffect, useRef, useState } from "react";

import {
  formatKobo,
  type StudentDetailDto,
  type StudentSlideoverSummaryDto,
} from "@school-kit/types";

import { DetailSlideover } from "@/components/shared/detail-slideover";
import { InlineAlert } from "@/components/shared/inline-alert";
import { StudentAvatar } from "@/components/students/student-avatar";
import { StudentStatusBadge } from "@/components/students/student-status-badge";
import { Button } from "@/components/ui/button";
import { ApiError } from "@/lib/api-client";
import { hasPermission } from "@/lib/auth/has-permission";
import { useAuth } from "@/lib/auth/use-auth";
import { formatDisplayDate } from "@/lib/dates/format-date";
import { usePhotoUrls } from "@/lib/photos/use-photo-urls";
import { adjacentId, positionLabel } from "@/lib/slideover/detail-slideover";
import { classLabel } from "@/lib/students/class-label";
import {
  getStudent,
  getStudentSlideoverSummary,
} from "@/lib/students/students-api";

const GENDER = { MALE: "Male", FEMALE: "Female", OTHER: "Other" } as const;

export function StudentSlideover({
  studentId,
  ids,
  onClose,
  onStep,
}: {
  studentId: string;
  /** Ids in the current filtered roster, for Prev/Next and position. */
  ids: readonly string[];
  onClose: () => void;
  onStep: (id: string) => void;
}) {
  const { permissions } = useAuth();
  const [student, setStudent] = useState<StudentDetailDto | null>(null);
  const [summary, setSummary] = useState<StudentSlideoverSummaryDto | null>(
    null,
  );
  const [error, setError] = useState<string | null>(null);
  const photos = usePhotoUrls(
    "student",
    student?.hasPhoto ? [student.id] : [],
  );
  // Stale-response guard: Prev/Next can change the record while a fetch is
  // in flight; only the latest request may paint, and the previous student
  // is cleared so their facts never show under the new selection.
  const loadSeq = useRef(0);

  const load = useCallback(async () => {
    const seq = ++loadSeq.current;
    setError(null);
    try {
      const [detail, sections] = await Promise.all([
        getStudent(studentId),
        getStudentSlideoverSummary(studentId),
      ]);
      if (loadSeq.current !== seq) return;
      setStudent(detail);
      setSummary(sections.studentId === studentId ? sections : null);
    } catch (e) {
      if (loadSeq.current !== seq) return;
      setStudent(null);
      setSummary(null);
      setError(
        e instanceof ApiError
          ? e.status === 404
            ? "This student could not be found. They may have been removed."
            : e.message
          : "Could not load this student. Try again.",
      );
    }
  }, [studentId]);

  useEffect(() => {
    setStudent(null);
    setSummary(null);
    void load();
  }, [load]);

  const current = student && student.id === studentId ? student : null;
  const prev = adjacentId(ids, studentId, -1);
  const next = adjacentId(ids, studentId, 1);
  const className = current?.currentEnrollment
    ? classLabel(
        current.currentEnrollment.classArm.classLevel.name,
        current.currentEnrollment.classArm.name,
      )
    : null;
  // The server already decided canOpenHealth by role; the permission check
  // mirrors the full profile's Health tab so the link never dead-ends.
  const showHealth =
    summary?.canOpenHealth === true &&
    hasPermission(permissions, "health.read");

  return (
    <DetailSlideover
      label="Student detail"
      eyebrow="Student"
      title={
        current ? (
          <span className="flex items-center gap-3">
            <StudentAvatar
              firstName={current.firstName}
              lastName={current.lastName}
              photoUrl={photos[current.id] ?? current.photoUrl}
              size="md"
            />
            <span className="min-w-0 break-words">
              {current.firstName}
              {current.middleName ? ` ${current.middleName}` : ""}{" "}
              {current.lastName}
            </span>
          </span>
        ) : (
          "Student"
        )
      }
      subtitle={
        current
          ? `${current.admissionNumber}${className ? ` · ${className}` : " · Not enrolled this term"}`
          : "Loading…"
      }
      status={
        current ? <StudentStatusBadge status={current.status} /> : null
      }
      position={positionLabel(ids, studentId)}
      onPrev={prev ? () => onStep(prev) : null}
      onNext={next ? () => onStep(next) : null}
      prevLabel="Previous student"
      nextLabel="Next student"
      onClose={onClose}
      footer={
        <Button asChild className="w-full">
          <Link href={`/students/${studentId}`}>Open full profile</Link>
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
          <Loader2 className="h-4 w-4 animate-spin" /> Loading student…
        </p>
      ) : (
        <div className="space-y-6 text-sm">
          <section aria-label="Student facts">
            <dl className="grid grid-cols-2 gap-x-4 gap-y-3">
              <Fact label="Class" value={className ?? "Not enrolled this term"} />
              <Fact label="Gender" value={GENDER[current.gender]} />
              {/* Exam-officer-minimised reads null these on the server; a
                  missing fact is simply not shown. */}
              {current.dateOfBirth ? (
                <Fact
                  label="Date of birth"
                  value={formatDisplayDate(current.dateOfBirth)}
                />
              ) : null}
              {current.admittedAt ? (
                <Fact
                  label="Admitted"
                  value={formatDisplayDate(current.admittedAt)}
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
            </dl>
          </section>

          <section aria-label="Guardians" className="space-y-2">
            <h3 className="font-semibold">Parent or guardian</h3>
            {current.guardians.length === 0 ? (
              <p className="text-muted-foreground">
                No guardian contact shown.
              </p>
            ) : (
              <ul className="space-y-2">
                {current.guardians.map((guardian) => (
                  <li
                    key={guardian.linkId}
                    className="rounded-md border p-3"
                  >
                    <p className="break-words font-medium">
                      {guardian.firstName} {guardian.lastName}
                      {guardian.isPrimary ? (
                        <span className="ml-2 text-xs font-normal text-muted-foreground">
                          Main contact
                        </span>
                      ) : null}
                    </p>
                    <p className="break-words text-muted-foreground">
                      {guardian.relationship} ·{" "}
                      <a
                        href={`tel:${guardian.phone}`}
                        className="text-primary hover:underline"
                      >
                        {guardian.phone}
                      </a>
                      {guardian.email ? ` · ${guardian.email}` : ""}
                    </p>
                  </li>
                ))}
              </ul>
            )}
          </section>

          {summary?.attendance ? (
            <section aria-label="Attendance this term" className="space-y-2">
              <h3 className="font-semibold">
                Attendance · {summary.attendance.termName}
              </h3>
              {summary.attendance.daysMarked === 0 ? (
                <p className="text-muted-foreground">
                  No register marks yet this term.
                </p>
              ) : (
                <dl className="grid grid-cols-2 gap-x-4 gap-y-3">
                  <Fact
                    label="Attendance"
                    value={
                      summary.attendance.attendanceRate === null
                        ? "—"
                        : `${(summary.attendance.attendanceRate / 100).toFixed(1)}%`
                    }
                  />
                  <Fact
                    label="Days marked"
                    value={String(summary.attendance.daysMarked)}
                  />
                  <Fact
                    label="Present"
                    value={String(
                      summary.attendance.presentCount +
                        summary.attendance.lateCount,
                    )}
                  />
                  <Fact
                    label="Absent"
                    value={String(summary.attendance.absentCount)}
                  />
                  {summary.attendance.lateCount > 0 ? (
                    <Fact
                      label="Late"
                      value={String(summary.attendance.lateCount)}
                    />
                  ) : null}
                  {summary.attendance.excusedCount > 0 ? (
                    <Fact
                      label="Excused"
                      value={String(summary.attendance.excusedCount)}
                    />
                  ) : null}
                </dl>
              )}
            </section>
          ) : null}

          {summary?.finance ? (
            <section aria-label="Fees" className="space-y-2">
              <h3 className="font-semibold">Fees</h3>
              <dl className="grid grid-cols-2 gap-x-4 gap-y-3">
                {summary.finance.outstandingKobo !== null ? (
                  <Fact
                    label="Outstanding"
                    value={formatKobo(summary.finance.outstandingKobo)}
                  />
                ) : null}
                {summary.finance.walletKobo !== null ? (
                  <Fact
                    label="Wallet balance"
                    value={formatKobo(summary.finance.walletKobo)}
                  />
                ) : null}
              </dl>
              <Button asChild variant="outline" size="sm">
                <Link href="/finance/invoices">Open invoices</Link>
              </Button>
            </section>
          ) : null}

          {showHealth ? (
            <section aria-label="Health record" className="space-y-2">
              <h3 className="font-semibold">Health</h3>
              <p className="text-muted-foreground">
                The health record opens on the full profile, where the read
                is recorded.
              </p>
              <Button asChild variant="outline" size="sm">
                <Link href={`/students/${studentId}`}>Open health record</Link>
              </Button>
            </section>
          ) : null}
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
