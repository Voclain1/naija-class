"use client";

// Behaviour incident slideover (wave 4): one incident in full over the
// incidents list, without losing the list behind it. There is no
// single-incident GET and none is invented here: the panel renders the row
// the server already scoped to this viewer in GET /behaviour/incidents
// (a teacher sees only incidents they recorded or witnessed), so a deep
// link to an incident outside that scope finds nothing to show rather
// than widening access. Staff only (C14); nothing here reaches a family.

import { Loader2 } from "lucide-react";

import type { BehaviourIncidentDto } from "@school-kit/types";

import { DetailSlideover } from "@/components/shared/detail-slideover";
import { InlineAlert } from "@/components/shared/inline-alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { formatDisplayDate } from "@/lib/dates/format-date";
import { adjacentId, positionLabel } from "@/lib/slideover/detail-slideover";

export function IncidentSlideover({
  incidentId,
  incident,
  listLoaded,
  ids,
  onClose,
  onStep,
  onWithdraw,
}: {
  incidentId: string;
  /** The scoped list row for this id, or null while loading / out of scope. */
  incident: BehaviourIncidentDto | null;
  listLoaded: boolean;
  /** Ids in the current incidents list, for Prev/Next and position. */
  ids: readonly string[];
  onClose: () => void;
  onStep: (id: string) => void;
  onWithdraw: (incident: BehaviourIncidentDto) => void;
}) {
  const current = incident && incident.id === incidentId ? incident : null;
  const prev = adjacentId(ids, incidentId, -1);
  const next = adjacentId(ids, incidentId, 1);
  const withdrawn = current?.withdrawnAt != null;

  return (
    <DetailSlideover
      label="Incident detail"
      eyebrow="Behaviour incident · Staff only"
      title={current ? current.place : "Incident"}
      subtitle={
        current
          ? `${formatDisplayDate(current.occurredOn)} · recorded by ${current.recordedByName ?? "staff"}`
          : listLoaded
            ? "Not in your incidents list"
            : "Loading…"
      }
      status={
        current ? (
          <Badge variant={withdrawn ? "muted" : "warning"}>
            {withdrawn ? "Withdrawn" : "Recorded"}
          </Badge>
        ) : null
      }
      position={positionLabel(ids, incidentId)}
      onPrev={prev ? () => onStep(prev) : null}
      onNext={next ? () => onStep(next) : null}
      prevLabel="Previous incident"
      nextLabel="Next incident"
      onClose={onClose}
      footer={
        current?.canWithdraw && !withdrawn ? (
          <Button
            type="button"
            variant="outline"
            className="w-full"
            onClick={() => onWithdraw(current)}
          >
            Withdraw incident
          </Button>
        ) : null
      }
    >
      {!current ? (
        listLoaded ? (
          <div className="space-y-3">
            <InlineAlert>
              This incident is not in the list you can see. It may have been
              withdrawn, or it belongs to a part of the school outside your
              scope.
            </InlineAlert>
            <Button type="button" variant="outline" onClick={onClose}>
              Back to incidents
            </Button>
          </div>
        ) : (
          <p className="flex items-center gap-2 text-sm text-muted-foreground">
            <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />{" "}
            Loading incident…
          </p>
        )
      ) : (
        <div className="space-y-6 text-sm">
          <section aria-label="What happened" className="space-y-2">
            <h3 className="font-semibold">What happened</h3>
            <p className="whitespace-pre-wrap break-words">
              {current.description}
            </p>
            <dl className="grid grid-cols-2 gap-x-4 gap-y-3 pt-1">
              <Fact label="Where" value={current.place} />
              <Fact
                label="When it happened"
                value={formatDisplayDate(current.occurredOn)}
              />
              <Fact
                label="Recorded by"
                value={current.recordedByName ?? "Staff"}
              />
              <Fact
                label="Recorded on"
                value={formatDisplayDate(current.createdAt)}
              />
              {withdrawn ? (
                <Fact
                  label="Withdrawn on"
                  value={formatDisplayDate(current.withdrawnAt)}
                />
              ) : null}
            </dl>
          </section>

          <section aria-label="Students involved" className="space-y-2">
            <h3 className="font-semibold">
              Students involved ({current.students.length})
            </h3>
            <ul className="space-y-2">
              {current.students.map((student) => (
                <li
                  key={student.recordId}
                  className="min-w-0 rounded-md border p-3"
                >
                  <p className="break-words font-medium">{student.name}</p>
                  {student.note !== current.description ? (
                    <p className="whitespace-pre-wrap break-words text-muted-foreground">
                      {student.note}
                    </p>
                  ) : (
                    <p className="text-muted-foreground">
                      Same note as the incident description.
                    </p>
                  )}
                </li>
              ))}
            </ul>
          </section>

          {current.witnesses.length > 0 ? (
            <section aria-label="Staff who saw it" className="space-y-2">
              <h3 className="font-semibold">Staff who saw it</h3>
              <p className="break-words text-muted-foreground">
                {current.witnesses.map((w) => w.name).join(", ")}
              </p>
            </section>
          ) : null}

          <p className="rounded-md bg-muted p-3 text-muted-foreground">
            Each student has this as a concern on their own record. Parents
            and students do not see incidents.
          </p>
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
