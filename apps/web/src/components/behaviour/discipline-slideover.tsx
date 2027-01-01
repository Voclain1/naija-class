"use client";

// Discipline slideover (wave 4): one proposed action in full over the
// decisions queue. Like incidents there is no single-action GET and none
// is invented: the panel renders the row GET /behaviour/discipline
// already scoped to this viewer, so the staff-only reason is shown only
// where the server already sent it. Read-only here — approve, reject,
// pass on and withdraw stay on the queue row, where their existing
// canDecide / canPass / canWithdraw gates and confirmations live.

import { Loader2 } from "lucide-react";

import {
  describeDisciplineAction,
  type DisciplineActionDto,
  type DisciplineActionStatus,
} from "@school-kit/types";

import { DetailSlideover } from "@/components/shared/detail-slideover";
import { InlineAlert } from "@/components/shared/inline-alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { formatDisplayDate } from "@/lib/dates/format-date";
import { adjacentId, positionLabel } from "@/lib/slideover/detail-slideover";

const STATUS_LABEL: Record<DisciplineActionStatus, string> = {
  PROPOSED: "Waiting for a decision",
  APPROVED: "Approved",
  REJECTED: "Rejected",
  WITHDRAWN: "Withdrawn",
};

export function DisciplineSlideover({
  actionId,
  action,
  listLoaded,
  ids,
  onClose,
  onStep,
}: {
  actionId: string;
  /** The scoped queue row for this id, or null while loading / decided. */
  action: DisciplineActionDto | null;
  listLoaded: boolean;
  /** Ids in the current decisions queue, for Prev/Next and position. */
  ids: readonly string[];
  onClose: () => void;
  onStep: (id: string) => void;
}) {
  const current = action && action.id === actionId ? action : null;
  const prev = adjacentId(ids, actionId, -1);
  const next = adjacentId(ids, actionId, 1);
  const notified =
    current?.type === "SUSPENSION" || current?.type === "EXCLUSION";

  return (
    <DetailSlideover
      label="Discipline detail"
      eyebrow="Discipline · Staff only"
      title={current ? describeDisciplineAction(current) : "Discipline"}
      subtitle={
        current
          ? current.studentName
          : listLoaded
            ? "Not in your decisions queue"
            : "Loading…"
      }
      status={
        current ? (
          <Badge
            variant={current.status === "PROPOSED" ? "warning" : "muted"}
          >
            {STATUS_LABEL[current.status]}
          </Badge>
        ) : null
      }
      position={positionLabel(ids, actionId)}
      onPrev={prev ? () => onStep(prev) : null}
      onNext={next ? () => onStep(next) : null}
      prevLabel="Previous discipline action"
      nextLabel="Next discipline action"
      onClose={onClose}
      footer={
        current ? (
          <Button
            type="button"
            variant="outline"
            className="w-full"
            onClick={onClose}
          >
            Back to the queue to decide
          </Button>
        ) : null
      }
    >
      {!current ? (
        listLoaded ? (
          <div className="space-y-3">
            <InlineAlert>
              This action is not in the queue you can see. It may already
              have been decided or withdrawn.
            </InlineAlert>
            <Button type="button" variant="outline" onClick={onClose}>
              Back to the queue
            </Button>
          </div>
        ) : (
          <p className="flex items-center gap-2 text-sm text-muted-foreground">
            <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />{" "}
            Loading discipline action…
          </p>
        )
      ) : (
        <div className="space-y-6 text-sm">
          <section aria-label="Reason" className="space-y-2">
            <h3 className="font-semibold">Reason (staff only)</h3>
            <p className="whitespace-pre-wrap break-words">{current.reason}</p>
            {current.decisionReason ? (
              <p className="whitespace-pre-wrap break-words text-muted-foreground">
                Decision: {current.decisionReason}
              </p>
            ) : null}
          </section>

          <section aria-label="History" className="space-y-2">
            <h3 className="font-semibold">History</h3>
            <dl className="grid grid-cols-2 gap-x-4 gap-y-3">
              <Fact label="Student" value={current.studentName} />
              <Fact
                label="Action"
                value={describeDisciplineAction(current)}
              />
              <Fact
                label={current.approvedOnProposal ? "Proposed and approved by" : "Proposed by"}
                value={current.proposedByName ?? "Staff"}
              />
              <Fact
                label="Proposed on"
                value={formatDisplayDate(current.proposedAt)}
              />
              {current.decidedAt && !current.approvedOnProposal ? (
                <>
                  <Fact
                    label={current.status === "REJECTED" ? "Rejected by" : "Decided by"}
                    value={current.decidedByName ?? "Staff"}
                  />
                  <Fact
                    label="Decided on"
                    value={formatDisplayDate(current.decidedAt)}
                  />
                </>
              ) : null}
              {current.passedToName ? (
                <>
                  <Fact label="Passed to" value={current.passedToName} />
                  {current.passedAt ? (
                    <Fact
                      label="Passed on"
                      value={formatDisplayDate(current.passedAt)}
                    />
                  ) : null}
                </>
              ) : null}
              {current.withdrawnAt ? (
                <Fact
                  label="Withdrawn on"
                  value={formatDisplayDate(current.withdrawnAt)}
                />
              ) : null}
            </dl>
            {current.passReason ? (
              <p className="whitespace-pre-wrap break-words text-muted-foreground">
                Passed on because: {current.passReason}
              </p>
            ) : null}
          </section>

          {notified && current.status !== "PROPOSED" && current.status !== "REJECTED" ? (
            <p className="rounded-md bg-muted p-3 text-muted-foreground">
              {current.guardiansNotified === 0
                ? "No parent could be reached by the app or SMS. Parents are told the action and its dates only, never the reason."
                : `${current.guardiansNotified} parent${current.guardiansNotified === 1 ? "" : "s"} told the action and its dates. They are never told the reason.`}
            </p>
          ) : (
            <p className="rounded-md bg-muted p-3 text-muted-foreground">
              Nobody decides their own proposal. If a suspension or exclusion
              is approved, parents are told the action and its dates, never
              the reason.
            </p>
          )}
        </div>
      )}
    </DetailSlideover>
  );
}

function Fact({ label, value }: { label: string; value: string }) {
  return (
    <div className="min-w-0">
      <dt className="text-xs uppercase tracking-wide text-muted-foreground">
        {label}
      </dt>
      <dd className="break-words">{value}</dd>
    </div>
  );
}
