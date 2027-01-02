"use client";

// Wave 10: exam-paper summary slideover. Inspect one paper — class,
// subject, term, sections as counts/marks, versions, gradebook column and
// what still blocks finalising — without leaving the papers list.
//
// Read-only by design: no editor, no finalise/duplicate/delete, no export
// and no question text or answers. The detail read is the existing
// server-gated GET /exam-papers/:id (same scope check as the editor
// page); examPaperSlideoverSummary strips it to counts before rendering,
// so answer material never reaches this panel. Opening the full paper
// stays a deliberate footer link to the existing editor route.

import { Loader2 } from "lucide-react";
import Link from "next/link";
import { useCallback, useEffect, useRef, useState } from "react";

import { DetailSlideover } from "@/components/shared/detail-slideover";
import { InlineAlert } from "@/components/shared/inline-alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { ApiError } from "@/lib/api-client";
import { formatDisplayDate } from "@/lib/dates/format-date";
import { getExamPaper } from "@/lib/exam-papers/exam-papers-api";
import { adjacentId, positionLabel } from "@/lib/slideover/detail-slideover";
import {
  examPaperSlideoverSummary,
  type ExamPaperSlideoverSummary,
} from "@/lib/slideover/exam-summary";

function Fact({ label, value }: { label: string; value: React.ReactNode }) {
  return (
    <div className="min-w-0">
      <dt className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
        {label}
      </dt>
      <dd className="mt-0.5 break-words font-medium">{value}</dd>
    </div>
  );
}

export function ExamPaperSlideover({
  paperId,
  ids,
  onClose,
  onStep,
}: {
  paperId: string;
  ids: readonly string[];
  onClose: () => void;
  onStep: (id: string) => void;
}) {
  const [summary, setSummary] = useState<ExamPaperSlideoverSummary | null>(
    null,
  );
  const [error, setError] = useState<string | null>(null);
  const loadSeq = useRef(0);

  const load = useCallback(async () => {
    const seq = ++loadSeq.current;
    setError(null);
    try {
      const detail = await getExamPaper(paperId);
      if (loadSeq.current !== seq) return;
      setSummary(
        detail.id === paperId ? examPaperSlideoverSummary(detail) : null,
      );
    } catch (e) {
      if (loadSeq.current !== seq) return;
      setSummary(null);
      setError(
        e instanceof ApiError
          ? e.status === 404
            ? "This paper could not be found. It may have been removed, or it is outside your subjects."
            : e.message
          : "Could not load this paper. Try again.",
      );
    }
  }, [paperId]);

  useEffect(() => {
    setSummary(null);
    void load();
  }, [load]);

  const current =
    summary && summary.paper.id === paperId ? summary : null;
  const paper = current?.paper ?? null;
  const prev = adjacentId(ids, paperId, -1);
  const next = adjacentId(ids, paperId, 1);

  return (
    <DetailSlideover
      label="Exam paper detail"
      eyebrow="Exam paper"
      title={paper ? paper.title : "Exam paper"}
      subtitle={
        paper
          ? `${paper.classLevelName} · ${paper.subjectName} · ${paper.termName}`
          : "Loading…"
      }
      status={
        paper ? (
          paper.status === "FINAL" ? (
            <Badge variant="success">Final</Badge>
          ) : (
            <Badge variant="outline">Draft</Badge>
          )
        ) : null
      }
      position={positionLabel(ids, paperId)}
      onPrev={prev ? () => onStep(prev) : null}
      onNext={next ? () => onStep(next) : null}
      prevLabel="Previous paper"
      nextLabel="Next paper"
      onClose={onClose}
      footer={
        <Button asChild className="w-full">
          <Link href={`/teacher/exam-papers/${paperId}`}>Open paper</Link>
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
      ) : !current || !paper ? (
        <p className="flex items-center gap-2 text-sm text-muted-foreground">
          <Loader2 className="h-4 w-4 animate-spin" /> Loading paper…
        </p>
      ) : (
        <div className="space-y-6 text-sm">
          <section aria-label="Paper facts">
            <dl className="grid grid-cols-2 gap-x-4 gap-y-3">
              <Fact
                label="Questions"
                value={`${paper.questionCount} · ${paper.totalMarks} marks`}
              />
              <Fact label="Time allowed" value={`${paper.durationMinutes} minutes`} />
              <Fact
                label="Versions"
                value={paper.versionCount === 1 ? "One (A)" : `${paper.versionCount} versions`}
              />
              <Fact
                label="Gradebook column"
                value={paper.componentLabel ?? "None"}
              />
              {paper.createdByName ? (
                <Fact label="Set by" value={paper.createdByName} />
              ) : null}
              {paper.status === "FINAL" && paper.finalisedAt ? (
                <Fact
                  label="Finalised"
                  value={`${formatDisplayDate(paper.finalisedAt)}${
                    paper.finalisedByName ? ` by ${paper.finalisedByName}` : ""
                  }`}
                />
              ) : null}
            </dl>
            {paper.instructions ? (
              <p className="mt-4 whitespace-pre-wrap break-words rounded-md bg-muted/40 p-3 text-muted-foreground">
                {paper.instructions}
              </p>
            ) : null}
          </section>

          <section aria-label="Sections" className="space-y-2">
            <h3 className="font-semibold">Sections</h3>
            {current.sections.length === 0 ? (
              <p className="text-muted-foreground">No sections yet.</p>
            ) : (
              <ul className="divide-y rounded-md border">
                {current.sections.map((section) => (
                  <li
                    key={section.id}
                    className="flex items-center justify-between gap-3 p-3"
                  >
                    <span className="min-w-0 break-words font-medium">
                      {section.title}
                    </span>
                    <span className="shrink-0 tabular-nums text-muted-foreground">
                      {section.questionCount} question
                      {section.questionCount === 1 ? "" : "s"} · {section.marks}{" "}
                      marks
                    </span>
                  </li>
                ))}
              </ul>
            )}
            <p className="text-xs text-muted-foreground">
              Question text and marking schemes stay in the full paper.
            </p>
          </section>

          {paper.status !== "FINAL" ? (
            <section aria-label="Readiness" className="space-y-2">
              <h3 className="font-semibold">Before it can be finalised</h3>
              {current.problems.length === 0 ? (
                <p className="text-muted-foreground">
                  Nothing is blocking this draft. Finalising stays in the
                  full paper.
                </p>
              ) : (
                <ul className="list-disc space-y-1 pl-5 text-muted-foreground">
                  {current.problems.map((problem) => (
                    <li key={problem} className="break-words">
                      {problem}
                    </li>
                  ))}
                </ul>
              )}
            </section>
          ) : null}
        </div>
      )}
    </DetailSlideover>
  );
}
