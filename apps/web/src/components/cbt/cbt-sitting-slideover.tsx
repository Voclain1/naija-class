"use client";

// Wave 10: CBT sitting summary slideover. Inspect one online exam —
// paper, classes, window, candidates and the online/on-paper split —
// without leaving the sittings list.
//
// Read-only by design: no publish/unpublish/close, no scheduling edit,
// no invigilator codes (that sheet is a separate audited read for
// cbt.manage), no candidate rows, results or theory marks. The detail
// read is the existing server-gated GET /cbt/sittings/:id;
// cbtSlideoverSummary picks only scheduling/count facts before render.

import { Loader2 } from "lucide-react";
import Link from "next/link";
import { useCallback, useEffect, useRef, useState } from "react";

import { DetailSlideover } from "@/components/shared/detail-slideover";
import { InlineAlert } from "@/components/shared/inline-alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { ApiError } from "@/lib/api-client";
import { getCbtSitting } from "@/lib/cbt/cbt-api";
import { cbtStatusLabel, describeSittingTime } from "@/lib/cbt/cbt-format";
import { formatDisplayDateTime } from "@/lib/dates/format-date";
import { adjacentId, positionLabel } from "@/lib/slideover/detail-slideover";
import {
  cbtSlideoverSummary,
  type CbtSlideoverSummary,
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

export function CbtSittingSlideover({
  sittingId,
  ids,
  onClose,
  onStep,
}: {
  sittingId: string;
  ids: readonly string[];
  onClose: () => void;
  onStep: (id: string) => void;
}) {
  const [summary, setSummary] = useState<CbtSlideoverSummary | null>(null);
  const [error, setError] = useState<string | null>(null);
  const loadSeq = useRef(0);

  const load = useCallback(async () => {
    const seq = ++loadSeq.current;
    setError(null);
    try {
      const detail = await getCbtSitting(sittingId);
      if (loadSeq.current !== seq) return;
      setSummary(detail.id === sittingId ? cbtSlideoverSummary(detail) : null);
    } catch (e) {
      if (loadSeq.current !== seq) return;
      setSummary(null);
      setError(
        e instanceof ApiError
          ? e.status === 404
            ? "This online exam could not be found. It may have been removed."
            : e.message
          : "Could not load this online exam. Try again.",
      );
    }
  }, [sittingId]);

  useEffect(() => {
    setSummary(null);
    void load();
  }, [load]);

  const current = summary && summary.id === sittingId ? summary : null;
  const prev = adjacentId(ids, sittingId, -1);
  const next = adjacentId(ids, sittingId, 1);

  return (
    <DetailSlideover
      label="Online exam detail"
      eyebrow="Online exam"
      title={current ? current.title : "Online exam"}
      subtitle={
        current
          ? `${current.classLevelName} ${current.subjectName} · ${current.termName}`
          : "Loading…"
      }
      status={
        current ? (
          <Badge
            variant={
              current.status === "PUBLISHED"
                ? "success"
                : current.status === "CLOSED"
                  ? "muted"
                  : "outline"
            }
          >
            {cbtStatusLabel(current.status)}
          </Badge>
        ) : null
      }
      position={positionLabel(ids, sittingId)}
      onPrev={prev ? () => onStep(prev) : null}
      onNext={next ? () => onStep(next) : null}
      prevLabel="Previous online exam"
      nextLabel="Next online exam"
      onClose={onClose}
      footer={
        <Button asChild className="w-full">
          <Link href={`/teacher/cbt/${sittingId}`}>Open online exam</Link>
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
          <Loader2 className="h-4 w-4 animate-spin" /> Loading online exam…
        </p>
      ) : (
        <div className="space-y-6 text-sm">
          <section aria-label="Sitting facts">
            <dl className="grid grid-cols-2 gap-x-4 gap-y-3">
              <Fact label="Paper" value={current.paperTitle} />
              <Fact label="Classes" value={current.armNames.join(", ")} />
              <Fact
                label="Candidates"
                value={`${current.candidateCount} student${current.candidateCount === 1 ? "" : "s"}`}
              />
              <Fact
                label="Versions"
                value={current.versionCount === 1 ? "One (A)" : `${current.versionCount} versions`}
              />
            </dl>
            <p className="mt-4 break-words rounded-md bg-muted/40 p-3 font-medium">
              {describeSittingTime(current)}
            </p>
          </section>

          <section aria-label="Question split" className="space-y-2">
            <h3 className="font-semibold">What is sat where</h3>
            <ul className="divide-y rounded-md border">
              <li className="flex items-center justify-between gap-3 p-3">
                <span className="min-w-0 break-words font-medium">
                  Online (multiple choice)
                </span>
                <span className="shrink-0 tabular-nums text-muted-foreground">
                  {current.objectiveQuestionCount} questions ·{" "}
                  {current.objectiveTotal} marks
                </span>
              </li>
              <li className="flex items-center justify-between gap-3 p-3">
                <span className="min-w-0 break-words font-medium">
                  On paper (theory)
                </span>
                <span className="shrink-0 tabular-nums text-muted-foreground">
                  {current.onPaperQuestionCount} questions ·{" "}
                  {current.onPaperTotal} marks
                </span>
              </li>
              <li className="flex items-center justify-between gap-3 p-3">
                <span className="min-w-0 break-words font-medium">
                  Paper total
                </span>
                <span className="shrink-0 tabular-nums text-muted-foreground">
                  {current.paperTotal} marks
                </span>
              </li>
            </ul>
            <p className="text-xs text-muted-foreground">
              Access codes, candidate progress and results stay in the full
              online exam.
            </p>
          </section>

          {(current.publishedAt || current.closedAt || current.packBuiltAt) && (
            <section aria-label="Sitting history">
              <dl className="grid grid-cols-2 gap-x-4 gap-y-3">
                {current.publishedAt ? (
                  <Fact
                    label="Published"
                    value={formatDisplayDateTime(current.publishedAt)}
                  />
                ) : null}
                {current.closedAt ? (
                  <Fact
                    label="Closed"
                    value={formatDisplayDateTime(current.closedAt)}
                  />
                ) : null}
                {current.packBuiltAt ? (
                  <Fact
                    label="Exam pack built"
                    value={formatDisplayDateTime(current.packBuiltAt)}
                  />
                ) : null}
              </dl>
            </section>
          )}
        </div>
      )}
    </DetailSlideover>
  );
}
