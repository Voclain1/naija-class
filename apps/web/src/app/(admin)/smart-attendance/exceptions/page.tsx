"use client";

/**
 * Smart Attendance — exceptions worklist.
 *
 * Three bounded queues for one school day:
 *  - ALREADY_IN scans (second check-in while a visit was open)
 *  - NO_OPEN_VISIT scans (check-out with nothing to close)
 *  - day records flagged reviewRequired / missing check-out
 * Each event can be corrected inline (VOID / IN / OUT + reason).
 */

import { useState } from "react";
import type { NamedPresenceEvent } from "@school-kit/types";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  BoundedNote,
  CorrectionForm,
  DayTable,
  EmptyNote,
  ErrorState,
  EventTable,
  Field,
  LoadingState,
  Panel,
  SmartAttendanceShell,
  StatCard,
  eventField,
  useAsync,
} from "@/components/smart-attendance/workspace";
import { listDays, listEvents } from "@/lib/smart-attendance/smart-attendance-api";
import { todayLagos } from "@/lib/smart-attendance/logic";
import { LogIn, LogOut, TriangleAlert } from "lucide-react";

const LIMIT = 100;

export default function SmartAttendanceExceptionsPage() {
  const [day, setDay] = useState(todayLagos());
  const [correcting, setCorrecting] = useState<NamedPresenceEvent | null>(null);

  const data = useAsync(async () => {
    const [alreadyIn, noOpenVisit, studentDays, staffDays] = await Promise.all([
      listEvents({ day, outcome: "ALREADY_IN", limit: LIMIT, offset: 0 }),
      listEvents({ day, outcome: "NO_OPEN_VISIT", limit: LIMIT, offset: 0 }),
      listDays({ day, kind: "STUDENT", limit: LIMIT, offset: 0 }),
      listDays({ day, kind: "STAFF", limit: LIMIT, offset: 0 }),
    ]);
    const flaggedDays = [...studentDays.data, ...staffDays.data].filter(
      (row) => row.reviewRequired || row.missingCheckout,
    );
    return {
      alreadyIn,
      noOpenVisit,
      flaggedDays,
      daysHasMore: studentDays.hasMore || staffDays.hasMore,
    };
  }, [day]);

  const correction = correcting && eventField(correcting, "id") ? (
    <CorrectionForm
      eventId={eventField(correcting, "id") as string}
      onDone={() => {
        setCorrecting(null);
        data.reload();
      }}
      onCancel={() => setCorrecting(null)}
    />
  ) : null;

  const actionFor = (event: NamedPresenceEvent) => {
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
  };

  return (
    <SmartAttendanceShell
      active="exceptions"
      title="Exceptions"
      subtitle="Scans the gate could not settle cleanly, and days that need a human decision. Work the queue, record a reason, move on."
    >
      <Panel
        title="Worklist date"
        description={`Queues are bounded to the first ${LIMIT} entries each for the selected day. Clear or narrow by date if a queue stays full.`}
      >
        <Field label="School day" htmlFor="exceptions-day" className="sm:max-w-56">
          <Input
            id="exceptions-day"
            type="date"
            value={day}
            onChange={(e) => {
              setDay(e.target.value || todayLagos());
              setCorrecting(null);
            }}
          />
        </Field>
      </Panel>

      {data.loading && !data.data ? (
        <LoadingState label={`Loading exceptions for ${day}…`} />
      ) : data.error && !data.data ? (
        <ErrorState error={data.error} onRetry={data.reload} />
      ) : data.data ? (
        <>
          <div className="grid gap-3 sm:grid-cols-3">
            <StatCard
              label="Already in"
              value={data.data.alreadyIn.data.length}
              hint={data.data.alreadyIn.hasMore ? `First ${LIMIT} — more exist` : "Second check-ins while a visit was open"}
              tone="gold"
              icon={<LogIn className="h-5 w-5" />}
            />
            <StatCard
              label="No open visit"
              value={data.data.noOpenVisit.data.length}
              hint={data.data.noOpenVisit.hasMore ? `First ${LIMIT} — more exist` : "Check-outs with nothing to close"}
              tone="rose"
              icon={<LogOut className="h-5 w-5" />}
            />
            <StatCard
              label="Days to review"
              value={data.data.flaggedDays.length}
              hint={data.data.daysHasMore ? "From bounded day pages — more may exist" : "Review flags and missing check-outs"}
              tone="sky"
              icon={<TriangleAlert className="h-5 w-5" />}
            />
          </div>

          {correction}

          <Panel
            title="Already in"
            description="Someone scanned in while already on site. Usually a double scan — void the duplicate, or record the true movement if the first scan was wrong."
          >
            {data.data.alreadyIn.data.length === 0 ? (
              <EmptyNote title="Clear" body={`No already-in scans for ${day}.`} />
            ) : (
              <div className="flex min-w-0 flex-col gap-3">
                <EventTable events={data.data.alreadyIn.data} renderAction={actionFor} caption="Already-in scans" />
                <BoundedNote shown={data.data.alreadyIn.data.length} hasMore={data.data.alreadyIn.hasMore} noun="scans" />
              </div>
            )}
          </Panel>

          <Panel
            title="No open visit"
            description="A check-out arrived with no open check-in. Record the missing check-in (IN) with the register time, or void the stray scan."
          >
            {data.data.noOpenVisit.data.length === 0 ? (
              <EmptyNote title="Clear" body={`No orphan check-outs for ${day}.`} />
            ) : (
              <div className="flex min-w-0 flex-col gap-3">
                <EventTable events={data.data.noOpenVisit.data} renderAction={actionFor} caption="No-open-visit scans" />
                <BoundedNote shown={data.data.noOpenVisit.data.length} hasMore={data.data.noOpenVisit.hasMore} noun="scans" />
              </div>
            )}
          </Panel>

          <Panel
            title="Days flagged for review"
            description="Day records the system could not settle: review required, or no check-out by close of day. Find the person's events in Students / Staff, then correct the underlying event."
          >
            {data.data.flaggedDays.length === 0 ? (
              <EmptyNote
                title="Nothing flagged"
                body={`No review flags or missing check-outs in the bounded day pages for ${day}.`}
              />
            ) : (
              <div className="flex min-w-0 flex-col gap-3">
                <DayTable days={data.data.flaggedDays} caption="Flagged attendance days" />
                <BoundedNote shown={data.data.flaggedDays.length} hasMore={data.data.daysHasMore} noun="flagged days" />
              </div>
            )}
          </Panel>
        </>
      ) : null}
    </SmartAttendanceShell>
  );
}
