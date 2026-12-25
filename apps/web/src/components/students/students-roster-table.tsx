"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";

import type { StudentDto } from "@school-kit/types";

import { StudentAvatar } from "@/components/students/student-avatar";
import { usePhotoUrls } from "@/lib/photos/use-photo-urls";
import { classLabel } from "@/lib/students/class-label";
import { StudentStatusBadge } from "@/components/students/student-status-badge";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";

interface Props {
  students: StudentDto[];
  /** The student open in the slideover, highlighted in the list. */
  selectedId?: string | null;
  /**
   * Open the student slideover over the list. Without it (other surfaces
   * reusing this table) the row still goes to the full profile.
   */
  onSelect?: (id: string) => void;
}

// Slice 9: the Class column is now wired. The roster API populates
// `currentEnrollment` on each StudentDto via a single batched join (see
// the slice-9 cp1 "no N+1" spec). Renders the level name + arm name
// when present, or "—" when the student has no current-term enrollment
// (admitted-not-yet-enrolled is a normal state).
// The row IS the link (look-and-feel.md). A "View" button repeated on every
// row put fifty identical controls down a column that carried no information,
// and at a real roster size that column is the loudest thing on the page.
//
// Accessibility is why the NAME is the anchor rather than the row: a clickable
// <tr> is not focusable and cannot be reached by keyboard, so the row click is
// a mouse convenience layered on top of a real link, never the only way in.
// The link text is the student's name, which also fixes what the old button's
// comment worked around — a screen reader listing links used to hear "View"
// fifty times with nothing to tell the children apart.
export function StudentsRosterTable({ students, selectedId, onSelect }: Props) {
  const router = useRouter();
  const photos = usePhotoUrls("student", students.filter((s) => s.hasPhoto).map((s) => s.id));
  return (
    <div className="overflow-hidden rounded-md border">
      <Table stackOnMobile>
        <TableHeader>
          <TableRow>
            <TableHead>Student</TableHead>
            <TableHead>Admission #</TableHead>
            <TableHead>Class</TableHead>
            <TableHead>Status</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {students.map((s) => (
            <TableRow
              key={s.id}
              onClick={() =>
                onSelect ? onSelect(s.id) : router.push(`/students/${s.id}`)
              }
              className={
                selectedId === s.id
                  ? "cursor-pointer bg-muted/60"
                  : "cursor-pointer"
              }
              aria-current={selectedId === s.id ? "true" : undefined}
            >
              <TableCell>
                <div className="flex items-center gap-3">
                  <StudentAvatar
                    firstName={s.firstName}
                    lastName={s.lastName}
                    photoUrl={photos[s.id] ?? s.photoUrl}
                    size="sm"
                  />
                  <Link
                    href={onSelect ? `/students?student=${s.id}` : `/students/${s.id}`}
                    className="font-medium hover:underline"
                    // The row's onClick would fire too; let the anchor do
                    // its own job. With a slideover, the anchor is the deep
                    // link to the panel (?student=<id>) and a plain click
                    // opens it in place; modified clicks (new tab etc.)
                    // keep the browser's behaviour.
                    onClick={(event) => {
                      event.stopPropagation();
                      if (
                        onSelect &&
                        !event.metaKey &&
                        !event.ctrlKey &&
                        !event.shiftKey &&
                        !event.altKey &&
                        event.button === 0
                      ) {
                        event.preventDefault();
                        onSelect(s.id);
                      }
                    }}
                  >
                    {s.lastName}, {s.firstName}
                    {s.middleName ? ` ${s.middleName.charAt(0)}.` : ""}
                  </Link>
                </div>
              </TableCell>
              <TableCell className="font-mono text-xs text-muted-foreground">
                {s.admissionNumber}
              </TableCell>
              <TableCell className="text-xs">
                {s.currentEnrollment ? (
                  <span className="font-medium">
                    {classLabel(
                      s.currentEnrollment.classArm.classLevel.name,
                      s.currentEnrollment.classArm.name,
                    )}
                  </span>
                ) : (
                  <span className="text-muted-foreground">—</span>
                )}
              </TableCell>
              <TableCell>
                {/* Exceptions get the badge; the norm gets quiet visible
                    text. A screen-reader-only "Active" left the Status
                    column looking broken/blank in live QA (#633), so the
                    normal state is now readable at a glance without a
                    column of identical green pills. */}
                {s.status === "ACTIVE" ? (
                  <span className="text-xs text-muted-foreground">Active</span>
                ) : (
                  <StudentStatusBadge status={s.status} />
                )}
              </TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
    </div>
  );
}
