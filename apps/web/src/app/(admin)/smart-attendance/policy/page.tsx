"use client";

/**
 * Smart Attendance — school policy.
 * Optimistic concurrency: saves carry expectedVersion; a 409 means
 * someone else saved first, so we refresh and ask the admin to re-apply.
 */

import { useEffect, useState, type FormEvent } from "react";
import { Loader2, RefreshCw } from "lucide-react";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  ErrorState,
  Field,
  FormStatus,
  LoadingState,
  Panel,
  SmartAttendanceShell,
  Toggle,
  WeekdayPicker,
  errMsg,
  hhmmToMinutes,
  isConflict,
  minutesToHHMM,
  pick,
  useAsync,
  type FormStatusState,
} from "@/components/smart-attendance/workspace";
import { getPolicy, putPolicy } from "@/lib/smart-attendance/smart-attendance-api";

interface PolicyForm {
  enabled: boolean;
  weekdays: number[];
  studentArrival: string;
  staffArrival: string;
  graceMinutes: string;
  version: number | null;
}

function toForm(policy: unknown): PolicyForm {
  return {
    enabled: pick<boolean>(policy, "enabled") ?? false,
    weekdays: pick<number[]>(policy, "weekdays", "schoolWeekdays") ?? [1, 2, 3, 4, 5],
    studentArrival: minutesToHHMM(
      pick<number>(policy, "studentArrival", "studentArrivalMinutes"),
    ),
    staffArrival: minutesToHHMM(
      pick<number>(policy, "staffArrival", "staffArrivalMinutes"),
    ),
    graceMinutes: String(pick<number>(policy, "graceMinutes") ?? 0),
    version: pick<number>(policy, "version", "policyVersion") ?? null,
  };
}

export default function SmartAttendancePolicyPage() {
  const policy = useAsync(() => getPolicy(), []);
  const [form, setForm] = useState<PolicyForm | null>(null);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<FormStatusState>(null);

  useEffect(() => {
    if (policy.data) setForm(toForm(policy.data));
  }, [policy.data]);

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!form) return;
    const studentArrivalMinutes = hhmmToMinutes(form.studentArrival);
    const staffArrivalMinutes = hhmmToMinutes(form.staffArrival);
    const graceMinutes = Number(form.graceMinutes);
    if (form.weekdays.length === 0) {
      setStatus({ kind: "error", text: "Pick at least one school day." });
      return;
    }
    if (studentArrivalMinutes === null || staffArrivalMinutes === null) {
      setStatus({ kind: "error", text: "Arrival times must be valid times of day." });
      return;
    }
    if (!Number.isInteger(graceMinutes) || graceMinutes < 0 || graceMinutes > 240) {
      setStatus({ kind: "error", text: "Grace must be a whole number of minutes between 0 and 240." });
      return;
    }
    setBusy(true);
    setStatus(null);
    try {
      const saved = await putPolicy({
        enabled: form.enabled,
        weekdays: form.weekdays,
        studentArrival: studentArrivalMinutes,
        staffArrival: staffArrivalMinutes,
        graceMinutes,
        ...(form.version !== null ? { expectedVersion: form.version } : {}),
      } as Parameters<typeof putPolicy>[0]);
      setForm(toForm(saved));
      setStatus({
        kind: "ok",
        text: "Policy saved. It applies to new scans; days already recorded keep the version they were judged under.",
      });
    } catch (err) {
      if (isConflict(err)) {
        setStatus({
          kind: "error",
          text: "Someone else saved the policy while you were editing. The latest version has been reloaded — check it and re-apply your change.",
        });
        policy.reload();
      } else {
        setStatus({ kind: "error", text: errMsg(err) });
      }
    } finally {
      setBusy(false);
    }
  }

  return (
    <SmartAttendanceShell
      active="policy"
      title="Attendance policy"
      subtitle="When the school day starts, how much grace latecomers get, and whether Smart Attendance is on at all."
    >
      {policy.loading && !form ? (
        <LoadingState label="Loading policy…" />
      ) : policy.error && !form ? (
        <ErrorState error={policy.error} onRetry={policy.reload} />
      ) : form ? (
        <Panel
          title={
            <span className="flex flex-wrap items-center gap-2">
              School policy
              {form.version !== null ? <Badge variant="outline">Version {form.version}</Badge> : null}
              <Badge variant={form.enabled ? "success" : "warning"}>
                {form.enabled ? "Enabled" : "Disabled"}
              </Badge>
            </span>
          }
          description="Arrival + grace is the lateness line: a first check-in after that counts late minutes on the day record."
          actions={
            <Button type="button" variant="outline" size="sm" onClick={policy.reload} disabled={busy || policy.loading}>
              <RefreshCw className={`h-4 w-4 ${policy.loading ? "animate-spin" : ""}`} aria-hidden />
              Reload
            </Button>
          }
        >
          <form onSubmit={submit} className="flex min-w-0 flex-col gap-5">
            <Toggle
              label="Smart Attendance enabled"
              description="When off, gate stations refuse scans and no new day records are created. Existing history stays readable."
              checked={form.enabled}
              onChange={(enabled) => setForm({ ...form, enabled })}
              disabled={busy}
            />

            <WeekdayPicker
              value={form.weekdays}
              onChange={(weekdays) => setForm({ ...form, weekdays })}
              disabled={busy}
              legend="School days"
            />

            <div className="grid gap-4 sm:grid-cols-3">
              <Field
                label="Student arrival time"
                htmlFor="policy-student-arrival"
                hint="First check-in after this time plus grace counts as late."
              >
                <Input
                  id="policy-student-arrival"
                  type="time"
                  value={form.studentArrival}
                  onChange={(e) => setForm({ ...form, studentArrival: e.target.value })}
                  disabled={busy}
                  required
                />
              </Field>
              <Field
                label="Staff arrival time"
                htmlFor="policy-staff-arrival"
                hint="Shift schedules, where enabled, override this per staff member."
              >
                <Input
                  id="policy-staff-arrival"
                  type="time"
                  value={form.staffArrival}
                  onChange={(e) => setForm({ ...form, staffArrival: e.target.value })}
                  disabled={busy}
                  required
                />
              </Field>
              <Field label="Grace (minutes)" htmlFor="policy-grace" hint="0–240 minutes after arrival before lateness counts.">
                <Input
                  id="policy-grace"
                  type="number"
                  inputMode="numeric"
                  min={0}
                  max={240}
                  step={1}
                  value={form.graceMinutes}
                  onChange={(e) => setForm({ ...form, graceMinutes: e.target.value })}
                  disabled={busy}
                  required
                />
              </Field>
            </div>

            <FormStatus status={status} />
            <div>
              <Button type="submit" disabled={busy}>
                {busy ? <Loader2 className="h-4 w-4 animate-spin" aria-hidden /> : null}
                {busy ? "Saving…" : "Save policy"}
              </Button>
            </div>
          </form>
        </Panel>
      ) : null}
      <Panel
        title="Offline scanning"
        description="Web gate scanning is online only. Offline capture is not available in the browser: if the connection drops, scans are not queued on this device and must be repeated after reconnecting. Enrolled native devices may queue provisional captures where the offline feature is enabled."
      >
        <p className="text-sm text-muted-foreground">
          Nothing captured on the web is ever shown as confirmed until the server accepts it.
        </p>
      </Panel>
    </SmartAttendanceShell>
  );
}
