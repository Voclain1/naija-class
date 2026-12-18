"use client";

/**
 * Smart Attendance — event history.
 * Bounded, filterable gate-event ledger with inline corrections.
 */

import { useState } from "react";
import type { NamedPresenceEvent } from "@school-kit/types";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  BoundedNote,
  CorrectionForm,
  EmptyNote,
  ErrorState,
  EventTable,
  Field,
  LoadingState,
  Pager,
  Panel,
  SmartAttendanceShell,
  eventField,
  selectCls,
  useAsync,
} from "@/components/smart-attendance/workspace";
import { listEvents } from "@/lib/smart-attendance/smart-attendance-api";
import { todayLagos } from "@/lib/smart-attendance/logic";

const PAGE_SIZE = 50;
const OUTCOMES = ["", "RECORDED", "ALREADY_IN", "NO_OPEN_VISIT", "VOIDED"] as const;

export default function SmartAttendanceEventsPage() {
  const [day, setDay] = useState(todayLagos());
  const [kind, setKind] = useState<"" | "STUDENT" | "STAFF">("");
  const [outcome, setOutcome] = useState<string>("");
  const [offset, setOffset] = useState(0);
  const [correcting, setCorrecting] = useState<NamedPresenceEvent | null>(null);

  const list = useAsync(
    () =>
      listEvents({
        day,
        ...(kind ? { kind } : {}),
        ...(outcome ? { outcome } : {}),
        limit: PAGE_SIZE,
        offset,
      }),
    [day, kind, outcome, offset],
  );

  const resetPage = () => {
    setOffset(0);
    setCorrecting(null);
  };

  return (
    <SmartAttendanceShell
      active="events"
      title="Event history"
      subtitle="Every gate scan, in the order the server settled it. Corrections add an audited entry — originals are never deleted."
    >
      <Panel title="Gate events" description="Filter by day, person type and outcome. Pages are bounded; use Next to walk older or newer entries within the filter.">
        <div className="mb-4 grid gap-3 sm:grid-cols-3">
          <Field label="School day" htmlFor="events-day">
            <Input
              id="events-day"
              type="date"
              value={day}
              onChange={(e) => {
                setDay(e.target.value || todayLagos());
                resetPage();
              }}
            />
          </Field>
          <Field label="Person type" htmlFor="events-kind">
            <select
              id="events-kind"
              className={selectCls}
              value={kind}
              onChange={(e) => {
                setKind(e.target.value as "" | "STUDENT" | "STAFF");
                resetPage();
              }}
            >
              <option value="">Students and staff</option>
              <option value="STUDENT">Students only</option>
              <option value="STAFF">Staff only</option>
            </select>
          </Field>
          <Field label="Outcome" htmlFor="events-outcome">
            <select
              id="events-outcome"
              className={selectCls}
              value={outcome}
              onChange={(e) => {
                setOutcome(e.target.value);
                resetPage();
              }}
            >
              {OUTCOMES.map((value) => (
                <option key={value || "all"} value={value}>
                  {value === ""
                    ? "All outcomes"
                    : value === "RECORDED"
                      ? "Recorded"
                      : value === "ALREADY_IN"
                        ? "Already in"
                        : value === "NO_OPEN_VISIT"
                          ? "No open visit"
                          : "Voided"}
                </option>
              ))}
            </select>
          </Field>
        </div>

        {list.loading && !list.data ? (
          <LoadingState label={`Loading events for ${day}…`} />
        ) : list.error && !list.data ? (
          <ErrorState error={list.error} onRetry={list.reload} />
        ) : !list.data || list.data.data.length === 0 ? (
          <EmptyNote
            title="No events match"
            body="Nothing was recorded for this day and filter combination. Widen the outcome filter or check the date."
          />
        ) : (
          <div className="flex min-w-0 flex-col gap-3">
            <EventTable
              events={list.data.data}
              caption={`Gate events for ${day}`}
              renderAction={(event) => {
                const id = eventField(event, "id");
                if (!id) return null;
                const open = correcting === event;
                return (
                  <Button
                    type="button"
                    size="sm"
                    variant={open ? "default" : "outline"}
                    aria-expanded={open}
                    onClick={() => setCorrecting(open ? null : event)}
                  >
                    {open ? "Close" : "Correct"}
                  </Button>
                );
              }}
            />
            {correcting && eventField(correcting, "id") ? (
              <CorrectionForm
                eventId={eventField(correcting, "id") as string}
                onDone={() => {
                  setCorrecting(null);
                  list.reload();
                }}
                onCancel={() => setCorrecting(null)}
              />
            ) : null}
            <BoundedNote shown={list.data.data.length} hasMore={list.data.hasMore} noun="events" />
            <Pager
              offset={offset}
              pageSize={PAGE_SIZE}
              shown={list.data.data.length}
              hasMore={list.data.hasMore}
              onPage={(next) => {
                setOffset(next);
                setCorrecting(null);
              }}
              disabled={list.loading}
            />
          </div>
        )}
      </Panel>
    </SmartAttendanceShell>
  );
}
