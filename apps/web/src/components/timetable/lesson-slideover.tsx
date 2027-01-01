"use client";

// Timetable lesson slideover (wave 9): one lesson read-only — subject,
// day, period times and teachers — without leaving the week's grid. There
// is no single-lesson endpoint and none is invented: the panel reads the
// lesson the grid already loaded from the server-gated timetable view, so
// it shows exactly what the grid shows, to exactly the callers who can
// read the timetable. The builder is NOT here: editing stays in the
// existing lesson editor, offered from the footer only to timetable.manage
// callers (the same gate that enables the grid's edit buttons today).
// Read-only callers, whose lesson buttons were previously disabled, can
// now open this panel.

import {
  formatMinuteOfDay,
  ISO_WEEKDAY_LABELS,
  type BellSlotDto,
  type LessonDto,
} from "@school-kit/types";

import { DetailSlideover } from "@/components/shared/detail-slideover";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { adjacentId, positionLabel } from "@/lib/slideover/detail-slideover";

export interface LessonSlideoverEntry {
  lesson: LessonDto;
  slot: BellSlotDto;
  /** Consecutive periods this lesson spans in the grid (1 = single). */
  span: number;
}

export function LessonSlideover({
  entry,
  entries,
  className,
  termName,
  canManage,
  onEdit,
  onClose,
  onStep,
}: {
  /** The open lesson, from the already-loaded timetable view. */
  entry: LessonSlideoverEntry;
  /** The week's lessons in day/period order, for Prev/Next and position. */
  entries: readonly LessonSlideoverEntry[];
  className: string;
  termName: string;
  /** timetable.manage — the builder's existing gate. */
  canManage: boolean;
  /** Opens the existing lesson editor for this lesson. */
  onEdit: () => void;
  onClose: () => void;
  onStep: (lessonId: string) => void;
}) {
  const { lesson, slot, span } = entry;
  const ids = entries.map((e) => e.lesson.id);
  const prev = adjacentId(ids, lesson.id, -1);
  const next = adjacentId(ids, lesson.id, 1);
  const day = ISO_WEEKDAY_LABELS[lesson.dayOfWeek] ?? `Day ${lesson.dayOfWeek}`;
  const teachers = lesson.teachers.map((t) => t.name).join(", ");

  return (
    <DetailSlideover
      label="Lesson detail"
      eyebrow={`Lesson · ${className}${termName ? ` · ${termName}` : ""}`}
      title={lesson.subjectName}
      subtitle={`${day} · ${slot.label} · ${formatMinuteOfDay(slot.startMinute)}–${formatMinuteOfDay(slot.endMinute)}`}
      status={
        <span className="flex flex-wrap gap-1.5">
          {span > 1 ? (
            <Badge variant="outline">{span} periods</Badge>
          ) : null}
          {lesson.teachers.length === 0 ? (
            <Badge variant="warning">No teacher yet</Badge>
          ) : null}
        </span>
      }
      position={positionLabel(ids, lesson.id)}
      onPrev={prev ? () => onStep(prev) : null}
      onNext={next ? () => onStep(next) : null}
      prevLabel="Previous lesson"
      nextLabel="Next lesson"
      onClose={onClose}
      footer={
        canManage ? (
          <Button type="button" className="w-full" onClick={onEdit}>
            Edit lesson
          </Button>
        ) : undefined
      }
    >
      <div className="space-y-6 text-sm">
        <section aria-label="Lesson facts">
          <dl className="grid grid-cols-2 gap-x-4 gap-y-3">
            <div className="min-w-0">
              <dt className="text-xs uppercase tracking-wide text-muted-foreground">
                Class
              </dt>
              <dd className="break-words">{className}</dd>
            </div>
            <div className="min-w-0">
              <dt className="text-xs uppercase tracking-wide text-muted-foreground">
                Subject
              </dt>
              <dd className="break-words">{lesson.subjectName}</dd>
            </div>
            <div className="min-w-0">
              <dt className="text-xs uppercase tracking-wide text-muted-foreground">
                Day
              </dt>
              <dd className="break-words">{day}</dd>
            </div>
            <div className="min-w-0">
              <dt className="text-xs uppercase tracking-wide text-muted-foreground">
                Period
              </dt>
              <dd className="break-words">
                {slot.label} · {formatMinuteOfDay(slot.startMinute)}–
                {formatMinuteOfDay(slot.endMinute)}
                {span > 1 ? ` · spans ${span} periods` : ""}
              </dd>
            </div>
            <div className="min-w-0">
              <dt className="text-xs uppercase tracking-wide text-muted-foreground">
                {lesson.teachers.length === 1 ? "Teacher" : "Teachers"}
              </dt>
              <dd className="break-words">{teachers || "No teacher yet"}</dd>
            </div>
            {termName ? (
              <div className="min-w-0">
                <dt className="text-xs uppercase tracking-wide text-muted-foreground">
                  Term
                </dt>
                <dd className="break-words">{termName}</dd>
              </div>
            ) : null}
          </dl>
        </section>
        {!canManage ? (
          <p className="text-muted-foreground">
            This is the published shape of the week as timetabled. Changes
            are made by whoever manages the timetable.
          </p>
        ) : null}
      </div>
    </DetailSlideover>
  );
}
