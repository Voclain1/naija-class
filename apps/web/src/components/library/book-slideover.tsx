"use client";

// Library book slideover (wave 7): catalogue facts, shelf availability and
// each copy's state — including who has a copy out and when it is due —
// without losing the catalogue search. One record is lazy-loaded on open
// from GET /library/books/:id, the same server-gated read the full book
// page uses, so borrower names show to exactly the callers they already
// show to. Editing, adding copies and issuing stay where they are; the
// full book page is linked from the footer.

import { Loader2 } from "lucide-react";
import Link from "next/link";
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";

import type { LibraryBookDto, LibraryCopyStatus } from "@school-kit/types";

import { DetailSlideover } from "@/components/shared/detail-slideover";
import { InlineAlert } from "@/components/shared/inline-alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { ApiError } from "@/lib/api-client";
import { formatKobo } from "@/lib/finance/format";
import { getBook } from "@/lib/library/library-api";
import { adjacentId, positionLabel } from "@/lib/slideover/detail-slideover";

const COPY_STATUS: Record<
  LibraryCopyStatus,
  { text: string; tone: "success" | "warning" | "muted" | "destructive" }
> = {
  AVAILABLE: { text: "On the shelf", tone: "success" },
  ON_LOAN: { text: "On loan", tone: "warning" },
  LOST: { text: "Lost", tone: "destructive" },
  WITHDRAWN: { text: "Withdrawn", tone: "muted" },
};

function formatDue(dueOn: string) {
  return new Date(`${dueOn}T00:00:00.000Z`).toLocaleDateString("en-NG", {
    day: "numeric",
    month: "short",
    year: "numeric",
    timeZone: "UTC",
  });
}

export function LibraryBookSlideover({
  bookId,
  ids,
  onClose,
  onStep,
}: {
  bookId: string;
  /** Ids in the current catalogue results, for Prev/Next and position. */
  ids: readonly string[];
  onClose: () => void;
  onStep: (id: string) => void;
}) {
  const [book, setBook] = useState<LibraryBookDto | null>(null);
  const [error, setError] = useState<string | null>(null);
  const loadSeq = useRef(0);

  const load = useCallback(async () => {
    const seq = ++loadSeq.current;
    setError(null);
    try {
      const detail = await getBook(bookId);
      if (loadSeq.current !== seq) return;
      setBook(detail);
    } catch (e) {
      if (loadSeq.current !== seq) return;
      setBook(null);
      setError(
        e instanceof ApiError
          ? e.status === 404
            ? "This book could not be found. It may have been removed."
            : e.message
          : "Could not load this book. Try again.",
      );
    }
  }, [bookId]);

  useEffect(() => {
    setBook(null);
    void load();
  }, [load]);

  const current = book && book.id === bookId ? book : null;
  const prev = adjacentId(ids, bookId, -1);
  const next = adjacentId(ids, bookId, 1);

  return (
    <DetailSlideover
      label="Library book detail"
      eyebrow="Library book"
      title={current ? current.title : "Book"}
      subtitle={
        current
          ? [current.authors, current.subjectName].filter(Boolean).join(" · ") ||
            "No author or subject recorded"
          : "Loading…"
      }
      status={
        current ? (
          <span className="flex flex-wrap gap-1.5">
            {current.referenceOnly ? (
              <Badge variant="muted">Reference only</Badge>
            ) : (
              <Badge
                variant={
                  current.copies > 0 && current.available === 0
                    ? "warning"
                    : "success"
                }
              >
                {current.available} of {current.copies} on the shelf
              </Badge>
            )}
            {current.shelfLocation ? (
              <Badge variant="outline">{current.shelfLocation}</Badge>
            ) : null}
          </span>
        ) : null
      }
      position={positionLabel(ids, bookId)}
      onPrev={prev ? () => onStep(prev) : null}
      onNext={next ? () => onStep(next) : null}
      prevLabel="Previous book"
      nextLabel="Next book"
      onClose={onClose}
      footer={
        <Button asChild className="w-full">
          <Link href={`/library/books/${bookId}`}>Open full book page</Link>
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
          <Loader2 className="h-4 w-4 animate-spin" /> Loading book…
        </p>
      ) : (
        <div className="space-y-6 text-sm">
          <section aria-label="Book facts">
            <dl className="grid grid-cols-2 gap-x-4 gap-y-3">
              {current.isbn ? <Fact label="ISBN" value={current.isbn} /> : null}
              {current.publisher ? (
                <Fact label="Publisher" value={current.publisher} />
              ) : null}
              {current.publishedYear ? (
                <Fact label="Published" value={String(current.publishedYear)} />
              ) : null}
              {current.levels.length > 0 ? (
                <Fact
                  label="For"
                  value={current.levels.map((l) => l.name).join(", ")}
                />
              ) : null}
              {current.replacementPrice != null ? (
                <Fact
                  label="Replacement price"
                  value={formatKobo(current.replacementPrice)}
                />
              ) : null}
            </dl>
          </section>

          <section aria-label="Copies" className="space-y-2">
            <h3 className="font-semibold">
              Copies ({current.copyList.length})
            </h3>
            {current.copyList.length === 0 ? (
              <p className="text-muted-foreground">
                No copies recorded yet.
              </p>
            ) : (
              <ul className="divide-y rounded-md border">
                {current.copyList.map((copy) => {
                  const state = COPY_STATUS[copy.status];
                  return (
                    <li key={copy.id} className="space-y-1 p-3">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <p className="min-w-0 break-all font-mono font-medium">
                          {copy.accessionNumber}
                        </p>
                        <Badge variant={state.tone}>{state.text}</Badge>
                      </div>
                      {copy.loan ? (
                        <p className="break-words text-muted-foreground">
                          With {copy.loan.borrower.name}
                          {copy.loan.borrower.detail
                            ? ` (${copy.loan.borrower.detail})`
                            : ""}{" "}
                          · due {formatDue(copy.loan.dueOn)}
                          {copy.loan.overdue
                            ? ` · ${copy.loan.daysLate} ${copy.loan.daysLate === 1 ? "day" : "days"} late`
                            : ""}
                          {copy.loan.renewals > 0
                            ? ` · renewed ${copy.loan.renewals} ${copy.loan.renewals === 1 ? "time" : "times"}`
                            : ""}
                        </p>
                      ) : null}
                      {copy.note ? (
                        <p className="break-words text-muted-foreground">
                          {copy.note}
                        </p>
                      ) : null}
                    </li>
                  );
                })}
              </ul>
            )}
          </section>
        </div>
      )}
    </DetailSlideover>
  );
}

function Fact({ label, value }: { label: string; value: ReactNode }) {
  return (
    <div className="min-w-0">
      <dt className="text-xs uppercase tracking-wide text-muted-foreground">
        {label}
      </dt>
      <dd className="break-words">{value}</dd>
    </div>
  );
}
