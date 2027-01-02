"use client";

// Homework summary slideover (wave 9): what was set, for which class, due
// when and by whom — the counter answer, without losing the class lookup.
// There is no single-homework read endpoint and none is invented: the
// panel reads the row the lookup already loaded from the server-gated
// GET /homework list, so it shows exactly what that list shows. Handed-in
// work and marking are NOT here: they stay behind the existing
// assignment.read gate on the full page, linked from the footer only for
// callers who already see that link in the list (a bursar with
// homework.read never sees it).

import Link from "next/link";
import type { ReactNode } from "react";

import type { HomeworkDto } from "@school-kit/types";

import { DetailSlideover } from "@/components/shared/detail-slideover";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { hasPermission } from "@/lib/auth/has-permission";
import { useAuth } from "@/lib/auth/use-auth";
import { adjacentId, positionLabel } from "@/lib/slideover/detail-slideover";

function formatDue(dueDate: string): string {
  return new Date(`${dueDate}T00:00:00.000Z`).toLocaleDateString("en-NG", {
    weekday: "long",
    day: "numeric",
    month: "long",
    year: "numeric",
    timeZone: "UTC",
  });
}

function formatPosted(postedAt: string | Date): string {
  return new Date(postedAt).toLocaleDateString("en-NG", {
    day: "numeric",
    month: "short",
    year: "numeric",
  });
}

export function HomeworkSlideover({
  item,
  items,
  today,
  onClose,
  onStep,
}: {
  /** The open homework, from the already-loaded lookup list. */
  item: HomeworkDto;
  /** Upcoming then recent, as listed, for Prev/Next and position. */
  items: readonly HomeworkDto[];
  /** Lagos today (YYYY-MM-DD), as the lookup computes it. */
  today: string;
  onClose: () => void;
  onStep: (id: string) => void;
}) {
  const { permissions } = useAuth();
  const ids = items.map((i) => i.id);
  const prev = adjacentId(ids, item.id, -1);
  const next = adjacentId(ids, item.id, 1);
  const due =
    item.dueDate === today
      ? "Due today"
      : item.dueDate < today
        ? `Was due ${formatDue(item.dueDate)}`
        : `Due ${formatDue(item.dueDate)}`;
  // Same gate as the list row's link: handed-in work is assignment.read,
  // which homework.read alone (the bursar) does not carry.
  const canSeeWork =
    item.collectsWork && hasPermission(permissions, "assignment.read");

  return (
    <DetailSlideover
      label="Homework detail"
      eyebrow={`Homework · ${item.className}`}
      title={item.title}
      subtitle={`${item.subjectName} · ${due}`}
      status={
        <span className="flex flex-wrap gap-1.5">
          {item.dueDate === today ? (
            <Badge variant="warning">Due today</Badge>
          ) : item.dueDate < today ? (
            <Badge variant="muted">Past due date</Badge>
          ) : null}
          {item.collectsWork ? (
            <Badge variant="outline">Work is handed in</Badge>
          ) : null}
          {item.withdrawnAt ? <Badge variant="muted">Withdrawn</Badge> : null}
        </span>
      }
      position={positionLabel(ids, item.id)}
      onPrev={prev ? () => onStep(prev) : null}
      onNext={next ? () => onStep(next) : null}
      prevLabel="Previous homework"
      nextLabel="Next homework"
      onClose={onClose}
      footer={
        canSeeWork ? (
          <Button asChild className="w-full">
            <Link href={`/homework/${item.id}`}>Open handed-in work</Link>
          </Button>
        ) : undefined
      }
    >
      <div className="space-y-6 text-sm">
        <section aria-label="Homework facts">
          <dl className="grid grid-cols-2 gap-x-4 gap-y-3">
            <Fact label="Class" value={item.className} />
            <Fact label="Subject" value={item.subjectName} />
            <Fact label="Due" value={formatDue(item.dueDate)} />
            <Fact label="Set" value={formatPosted(item.postedAt)} />
            {item.postedByName ? (
              <Fact label="Set by" value={item.postedByName} />
            ) : null}
          </dl>
        </section>

        <section aria-label="Instructions" className="space-y-2">
          <h3 className="font-semibold">Instructions</h3>
          {item.instructions ? (
            <p className="whitespace-pre-line break-words">
              {item.instructions}
            </p>
          ) : (
            <p className="text-muted-foreground">
              No written instructions were recorded for this homework.
            </p>
          )}
        </section>
      </div>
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
