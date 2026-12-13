"use client";

/**
 * Smart Attendance — feature settings.
 *
 * Four school-level feature switches (offline, mobile, schedules,
 * notifications) plus read-only platform readiness: a feature can be
 * switched on here yet still wait on the platform (e.g. push provider)
 * before it does anything. Copy says which is which.
 */

import { useEffect, useState, type FormEvent } from "react";
import { BellRing, Loader2, WifiOff } from "lucide-react";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  ErrorState,
  FormStatus,
  LoadingState,
  Panel,
  SmartAttendanceShell,
  Toggle,
  errMsg,
  pick,
  useAsync,
  type FormStatusState,
} from "@/components/smart-attendance/workspace";
import { getFeatures, putFeatures } from "@/lib/smart-attendance/smart-attendance-api";

interface Features {
  offline: boolean;
  mobile: boolean;
  schedules: boolean;
  notifications: boolean;
}

function toFeatures(payload: unknown): Features {
  const source = pick<Record<string, unknown>>(payload, "features", "flags") ?? payload;
  return {
    offline: pick<boolean>(source, "offline", "offlineEnabled") ?? false,
    mobile: pick<boolean>(source, "mobile") ?? false,
    schedules: pick<boolean>(source, "schedules") ?? false,
    notifications: pick<boolean>(source, "notifications") ?? false,
  };
}

const READINESS_ROWS: { key: string; label: string; aliases: string[] }[] = [
  { key: "offline", label: "Offline device capture", aliases: ["offline", "offlineEnabled", "offlineCapture", "offlineReady"] },
  { key: "mobile", label: "Mobile app scanning", aliases: ["mobile", "mobileReady"] },
  { key: "schedules", label: "Shift schedules", aliases: ["schedules", "schedulesReady"] },
  { key: "notifications", label: "Push notifications", aliases: ["notifications", "push", "notificationsReady", "pushReady"] },
];

export default function SmartAttendanceSettingsPage() {
  const features = useAsync(() => getFeatures(), []);
  const [form, setForm] = useState<Features | null>(null);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<FormStatusState>(null);

  useEffect(() => {
    if (features.data) setForm(toFeatures(features.data));
  }, [features.data]);

  const readiness = features.data?.platform ?? null;

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!form) return;
    setBusy(true);
    setStatus(null);
    try {
      const saved = await putFeatures({ ...form });
      setForm(toFeatures(saved));
      setStatus({
        kind: "ok",
        text: "Feature settings saved. Anything still waiting on platform readiness below stays inactive until the platform side is ready.",
      });
      features.reload();
    } catch (err) {
      setStatus({ kind: "error", text: errMsg(err) });
    } finally {
      setBusy(false);
    }
  }

  return (
    <SmartAttendanceShell
      active="settings"
      title="Settings"
      subtitle="Which Smart Attendance capabilities this school uses. The gate scanner and day records work regardless; these switches light up the extras."
    >
      {features.loading && !form ? (
        <LoadingState label="Loading feature settings…" />
      ) : features.error && !form ? (
        <ErrorState error={features.error} onRetry={features.reload} />
      ) : form ? (
        <>
          <Panel
            title="Features"
            description="Switching a feature off hides its workflows and stops its processing; history already recorded is kept."
          >
            <form onSubmit={submit} className="flex min-w-0 flex-col gap-3">
              <Toggle
                label="Offline capture (enrolled devices)"
                description="Enrolled tablets and phones may queue scans without a connection and sync later; unsettled scans go to Reviews. Offline capture in the web browser stays disabled either way — a browser tab is not a safe queue."
                checked={form.offline}
                onChange={(offline) => setForm({ ...form, offline })}
                disabled={busy}
              />
              <Toggle
                label="Mobile scanning"
                description="Staff may scan from the mobile app for stations they operate."
                checked={form.mobile}
                onChange={(mobile) => setForm({ ...form, mobile })}
                disabled={busy}
              />
              <Toggle
                label="Shift schedules"
                description="Staff lateness is judged against shift rules in Schedules instead of the single policy arrival time."
                checked={form.schedules}
                onChange={(schedules) => setForm({ ...form, schedules })}
                disabled={busy}
              />
              <Toggle
                label="Notifications"
                description="Arrival and exception alerts. Push is off by default for every recipient until they opt in, and quiet hours are enforced server-side — switching this on never blasts the whole school."
                checked={form.notifications}
                onChange={(notifications) => setForm({ ...form, notifications })}
                disabled={busy}
              />
              <FormStatus status={status} />
              <div>
                <Button type="submit" disabled={busy}>
                  {busy ? <Loader2 className="h-4 w-4 animate-spin" aria-hidden /> : null}
                  {busy ? "Saving…" : "Save settings"}
                </Button>
              </div>
            </form>
          </Panel>

          <Panel
            title="Platform readiness"
            description="Read-only. A feature switched on above only works once its platform side reports ready here."
          >
            {readiness ? (
              <ul className="flex min-w-0 flex-col divide-y divide-border/60">
                {READINESS_ROWS.map((row) => {
                  const value = pick<boolean>(readiness, ...row.aliases);
                  return (
                    <li key={row.key} className="flex flex-wrap items-center justify-between gap-2 py-3">
                      <span className="text-sm font-medium">{row.label}</span>
                      {value === undefined ? (
                        <Badge variant="muted">Not reported</Badge>
                      ) : value ? (
                        <Badge variant="success">Ready</Badge>
                      ) : (
                        <Badge variant="warning">Waiting on platform</Badge>
                      )}
                    </li>
                  );
                })}
              </ul>
            ) : (
              <p className="text-sm text-muted-foreground">
                The platform did not report readiness with these settings. Treat
                newly enabled features as pending until they visibly work at the
                gate, and check back here after saving.
              </p>
            )}
          </Panel>

          <div className="grid min-w-0 gap-5 lg:grid-cols-2">
            <Panel
              title={
                <span className="flex items-center gap-2">
                  <WifiOff className="h-5 w-5 text-emerald-700 dark:text-emerald-400" aria-hidden />
                  How offline really works
                </span>
              }
            >
              <ul className="list-disc space-y-1.5 pl-5 text-sm leading-relaxed text-muted-foreground">
                <li>Only enrolled devices capture offline. The web gate scanner needs a live connection and says so when it loses one.</li>
                <li>Queued device scans sync when the connection returns and settle against the day they were captured.</li>
                <li>Anything that cannot settle cleanly waits in Reviews for a supervisor decision with a reason code.</li>
              </ul>
            </Panel>
            <Panel
              title={
                <span className="flex items-center gap-2">
                  <BellRing className="h-5 w-5 text-emerald-700 dark:text-emerald-400" aria-hidden />
                  How notifications behave
                </span>
              }
            >
              <ul className="list-disc space-y-1.5 pl-5 text-sm leading-relaxed text-muted-foreground">
                <li>Push is default-off: nobody receives attendance pushes until they personally opt in.</li>
                <li>Quiet hours are enforced on the server, so late syncs do not wake parents or staff.</li>
                <li>Turning notifications off here stops new alerts; it does not delete anyone&rsquo;s opt-in choice.</li>
              </ul>
            </Panel>
          </div>
        </>
      ) : null}
    </SmartAttendanceShell>
  );
}
