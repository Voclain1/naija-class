"use client";

/**
 * Smart Attendance — offline supervisor reviews.
 *
 * Scans captured offline on enrolled devices can land in a review queue
 * instead of settling automatically. A supervisor accepts or rejects
 * each one with a reason code; the pairing is enforced here and again
 * server-side:
 *   accept → SUPERVISOR_REGISTER | VERIFIED_STATION_LOG
 *   reject → INSUFFICIENT_EVIDENCE | INCORRECT_CAPTURE
 */

import { useState } from "react";
import { Check, Loader2, X } from "lucide-react";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  BoundedNote,
  DirectionBadge,
  EmptyNote,
  ErrorState,
  Field,
  FormStatus,
  LoadingState,
  Panel,
  PersonRef,
  SmartAttendanceShell,
  errMsg,
  pick,
  selectCls,
  useAsync,
  type FormStatusState,
} from "@/components/smart-attendance/workspace";
import {
  decideOfflineReview,
  listOfflineReviews,
} from "@/lib/smart-attendance/smart-attendance-api";
import { formatTimeLagos, personContext, shortHolderId } from "@/lib/smart-attendance/logic";

const ACCEPT_REASONS = [
  { value: "SUPERVISOR_REGISTER", label: "Confirmed in supervisor register" },
  { value: "VERIFIED_STATION_LOG", label: "Verified against station log" },
] as const;

const REJECT_REASONS = [
  { value: "INSUFFICIENT_EVIDENCE", label: "Insufficient evidence" },
  { value: "INCORRECT_CAPTURE", label: "Incorrect capture" },
] as const;

type Decision = { accept: boolean; reason: string };

export default function SmartAttendanceReviewsPage() {
  const reviews = useAsync(() => listOfflineReviews(), []);
  const [decisions, setDecisions] = useState<Record<string, Decision>>({});
  const [busyId, setBusyId] = useState<string | null>(null);
  const [status, setStatus] = useState<FormStatusState>(null);

  const rows = reviews.data?.data ?? [];

  function decisionFor(id: string): Decision {
    return decisions[id] ?? { accept: true, reason: ACCEPT_REASONS[0].value };
  }

  function setAccept(id: string, accept: boolean) {
    // Reason codes are paired with the decision — switching sides resets
    // the reason to that side's first code so an invalid pair can never
    // be submitted.
    setDecisions((prev) => ({
      ...prev,
      [id]: {
        accept,
        reason: accept ? ACCEPT_REASONS[0].value : REJECT_REASONS[0].value,
      },
    }));
  }

  async function submit(id: string) {
    const decision = decisionFor(id);
    setBusyId(id);
    setStatus(null);
    try {
      await decideOfflineReview(id, {
        accept: decision.accept,
        reason: decision.reason,
      });
      setStatus({
        kind: "ok",
        text: decision.accept
          ? "Scan accepted — it now settles into the day record."
          : "Scan rejected — it stays in the audit trail but does not count.",
      });
      reviews.reload();
    } catch (err) {
      setStatus({ kind: "error", text: errMsg(err) });
    } finally {
      setBusyId(null);
    }
  }

  return (
    <SmartAttendanceShell
      active="reviews"
      title="Offline reviews"
      subtitle="Offline device scans waiting for a supervisor's judgement. Accept what the register proves; reject what it cannot."
    >
      <FormStatus status={status} />
      <Panel
        title="Waiting for review"
        description="Each decision needs a reason code and is audited. Web offline capture is disabled — this queue only receives scans from enrolled devices."
      >
        {reviews.loading && !reviews.data ? (
          <LoadingState label="Loading review queue…" />
        ) : reviews.error && !reviews.data ? (
          <ErrorState error={reviews.error} onRetry={reviews.reload} />
        ) : rows.length === 0 ? (
          <EmptyNote
            title="Queue is clear"
            body="No offline scans are waiting for review. When a device syncs scans that cannot settle automatically, they will appear here."
          />
        ) : (
          <ul className="flex min-w-0 flex-col gap-3">
            {rows.map((row) => {
              const id = row.id;
              const cardId = row.cardId;
              const capturedAt = pick<string>(row, "capturedAt", "occurredAt", "createdAt");
              const grant = pick<Record<string, unknown>>(row, "grant");
              const grantDevice = pick<Record<string, unknown>>(grant, "device");
              const stationId =
                pick<string>(row, "stationId") ?? pick<string>(grantDevice, "stationId");
              const deviceLabel = pick<string>(grantDevice, "label");
              const queueReason = row.reason;
              const personName = row.person.displayName;
              const context = personContext(row.person);
              const decision = decisionFor(id);
              const busy = busyId === id;
              const reasons = decision.accept ? ACCEPT_REASONS : REJECT_REASONS;
              return (
                <li
                  key={id}
                  className="flex min-w-0 flex-col gap-3 rounded-2xl border border-border/80 bg-stone-50 p-4 dark:bg-stone-900/40"
                >
                  <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
                    {personName ? (
                      <PersonRef holderId={cardId ?? id} person={row.person} />
                    ) : cardId ? (
                      <span className="inline-flex items-center gap-1.5">
                        <Badge variant="muted">Card</Badge>
                        <code title={cardId} className="rounded-md bg-stone-100 px-1.5 py-0.5 font-mono text-xs dark:bg-stone-800">
                          {shortHolderId(cardId)}
                        </code>
                      </span>
                    ) : (
                      <Badge variant="warning">Unmatched credential</Badge>
                    )}
                    {context && !personName ? (
                      <span className="text-xs text-muted-foreground">{context}</span>
                    ) : null}
                    {row.operatorDisplayName ? (
                      <span className="text-xs text-muted-foreground">
                        Operator {row.operatorDisplayName}
                      </span>
                    ) : null}
                    {row.reviewerDisplayName ? (
                      <span className="text-xs text-muted-foreground">
                        Reviewed by {row.reviewerDisplayName}
                      </span>
                    ) : null}
                    <DirectionBadge direction={pick<string>(row, "direction")} />
                    <span className="text-sm tabular-nums text-muted-foreground">
                      {capturedAt ? `Captured ${formatTimeLagos(capturedAt)}` : "Capture time unknown"}
                    </span>
                    {stationId ? (
                      <span className="text-xs text-muted-foreground">
                        Station{" "}
                        <code title={stationId} className="font-mono">{shortHolderId(stationId)}</code>
                      </span>
                    ) : null}
                    {deviceLabel ? (
                      <span className="text-xs text-muted-foreground">Device {deviceLabel}</span>
                    ) : null}
                    {queueReason ? (
                      <span className="text-xs text-muted-foreground">Queued: {queueReason}</span>
                    ) : null}
                  </div>

                  <div className="grid min-w-0 gap-3 sm:grid-cols-[auto_minmax(0,1fr)_auto] sm:items-end">
                    <fieldset disabled={busy}>
                      <legend className="mb-1.5 text-sm font-medium">Decision</legend>
                      <div className="flex overflow-hidden rounded-xl ring-1 ring-inset ring-border" role="group" aria-label={`Decision for review ${shortHolderId(id)}`}>
                        <button
                          type="button"
                          aria-pressed={decision.accept}
                          onClick={() => setAccept(id, true)}
                          className={`inline-flex min-h-10 items-center gap-1.5 px-3.5 text-sm font-medium focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:opacity-50 ${
                            decision.accept
                              ? "bg-emerald-700 text-white"
                              : "bg-background hover:bg-emerald-50 dark:hover:bg-emerald-950/40"
                          }`}
                        >
                          <Check className="h-4 w-4" aria-hidden /> Accept
                        </button>
                        <button
                          type="button"
                          aria-pressed={!decision.accept}
                          onClick={() => setAccept(id, false)}
                          className={`inline-flex min-h-10 items-center gap-1.5 px-3.5 text-sm font-medium focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:opacity-50 ${
                            !decision.accept
                              ? "bg-rose-700 text-white"
                              : "bg-background hover:bg-rose-50 dark:hover:bg-rose-950/40"
                          }`}
                        >
                          <X className="h-4 w-4" aria-hidden /> Reject
                        </button>
                      </div>
                    </fieldset>

                    <Field label="Reason" htmlFor={`review-reason-${id}`}>
                      <select
                        id={`review-reason-${id}`}
                        className={selectCls}
                        value={decision.reason}
                        disabled={busy}
                        onChange={(e) =>
                          setDecisions((prev) => ({
                            ...prev,
                            [id]: { ...decisionFor(id), reason: e.target.value },
                          }))
                        }
                      >
                        {reasons.map((reason) => (
                          <option key={reason.value} value={reason.value}>
                            {reason.label}
                          </option>
                        ))}
                      </select>
                    </Field>

                    <Button type="button" disabled={busy} onClick={() => submit(id)}>
                      {busy ? <Loader2 className="h-4 w-4 animate-spin" aria-hidden /> : null}
                      {busy ? "Recording…" : "Record decision"}
                    </Button>
                  </div>
                </li>
              );
            })}
          </ul>
        )}
        {reviews.data?.hasMore ? (
          <BoundedNote shown={rows.length} hasMore noun="reviews" />
        ) : null}
      </Panel>
    </SmartAttendanceShell>
  );
}
