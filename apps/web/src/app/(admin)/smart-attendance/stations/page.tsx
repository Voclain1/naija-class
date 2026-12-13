"use client";

/**
 * Smart Attendance — gate stations admin.
 * A station is a named scanning point bound to one operator. The operator
 * is entered by staff UUID for now; a staff picker is pending (Codex).
 */

import { useState, type FormEvent } from "react";
import { Loader2, Plus, ScanLine } from "lucide-react";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  EmptyNote,
  ErrorState,
  Field,
  FormStatus,
  LoadingState,
  Panel,
  SmartAttendanceShell,
  Toggle,
  asArray,
  errMsg,
  pick,
  selectCls,
  useAsync,
  type FormStatusState,
} from "@/components/smart-attendance/workspace";
import { listStations, putStation } from "@/lib/smart-attendance/smart-attendance-api";
import { shortHolderId } from "@/lib/smart-attendance/logic";

type Direction = "IN" | "OUT" | "BOTH";

interface StationForm {
  id: string;
  name: string;
  operatorId: string;
  direction: Direction;
  enabled: boolean;
}

const blankForm = (): StationForm => ({
  id: crypto.randomUUID(),
  name: "",
  operatorId: "",
  direction: "BOTH",
  enabled: true,
});

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export default function SmartAttendanceStationsPage() {
  const stations = useAsync(() => listStations(false), []);
  const [form, setForm] = useState<StationForm | null>(null);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<FormStatusState>(null);

  const rows = asArray(stations.data);

  function edit(row: Record<string, unknown>) {
    setStatus(null);
    setForm({
      id: String(pick(row, "id") ?? crypto.randomUUID()),
      name: String(pick(row, "name") ?? ""),
      operatorId: String(pick(row, "operatorId", "operatorStaffId") ?? ""),
      direction: (pick<string>(row, "direction", "directionMode") ?? "BOTH") as Direction,
      enabled: pick<boolean>(row, "enabled") ?? true,
    });
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!form) return;
    if (!form.name.trim()) {
      setStatus({ kind: "error", text: "Give the station a name gate staff will recognise." });
      return;
    }
    if (!UUID_RE.test(form.operatorId.trim())) {
      setStatus({
        kind: "error",
        text: "Operator must be a staff UUID. Copy it from the staff record until the staff picker lands.",
      });
      return;
    }
    setBusy(true);
    setStatus(null);
    try {
      await putStation({
        id: form.id,
        name: form.name.trim(),
        operatorId: form.operatorId.trim(),
        direction: form.direction,
        enabled: form.enabled,
      });
      setStatus({ kind: "ok", text: `Station “${form.name.trim()}” saved.` });
      setForm(null);
      stations.reload();
    } catch (err) {
      setStatus({ kind: "error", text: errMsg(err) });
    } finally {
      setBusy(false);
    }
  }

  return (
    <SmartAttendanceShell
      active="stations"
      title="Gate stations"
      subtitle="Scanning points at the gate. Each station belongs to one operator and records check-ins, check-outs, or both."
      actions={
        <Button
          type="button"
          size="sm"
          variant="secondary"
          onClick={() => {
            setStatus(null);
            setForm(blankForm());
          }}
        >
          <Plus className="h-4 w-4" aria-hidden /> New station
        </Button>
      }
    >
      {form ? (
        <Panel
          title={rows.some((r) => pick(r, "id") === form.id) ? "Edit station" : "New station"}
          description="The station ID is generated in your browser and stays fixed for the life of the station — devices enrol against it."
        >
          <form onSubmit={submit} className="flex min-w-0 flex-col gap-4">
            <div className="grid gap-4 sm:grid-cols-2">
              <Field label="Station name" htmlFor="station-name">
                <Input
                  id="station-name"
                  value={form.name}
                  onChange={(e) => setForm({ ...form, name: e.target.value })}
                  placeholder="e.g. Main gate — morning"
                  disabled={busy}
                  required
                />
              </Field>
              <Field label="Direction" htmlFor="station-direction">
                <select
                  id="station-direction"
                  className={selectCls}
                  value={form.direction}
                  onChange={(e) => setForm({ ...form, direction: e.target.value as Direction })}
                  disabled={busy}
                >
                  <option value="BOTH">Check-in and check-out</option>
                  <option value="IN">Check-in only</option>
                  <option value="OUT">Check-out only</option>
                </select>
              </Field>
              <Field
                label="Operator staff ID (UUID)"
                htmlFor="station-operator"
                hint="Paste the operator's staff UUID. A searchable staff picker is pending — until it lands, copy the ID from the staff record. The operator is who the station's scans are attributed to."
                className="sm:col-span-2"
              >
                <Input
                  id="station-operator"
                  value={form.operatorId}
                  onChange={(e) => setForm({ ...form, operatorId: e.target.value })}
                  placeholder="xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx"
                  className="font-mono"
                  autoComplete="off"
                  spellCheck={false}
                  disabled={busy}
                  required
                />
              </Field>
            </div>
            <p className="text-xs text-muted-foreground">
              Station ID{" "}
              <code className="break-all rounded-md bg-stone-100 px-1.5 py-0.5 font-mono dark:bg-stone-800">
                {form.id}
              </code>
            </p>
            <Toggle
              label="Station enabled"
              description="Disabled stations refuse scans. Use this to retire a gate point without deleting its history."
              checked={form.enabled}
              onChange={(enabled) => setForm({ ...form, enabled })}
              disabled={busy}
            />
            <FormStatus status={status} />
            <div className="flex flex-wrap gap-2">
              <Button type="submit" disabled={busy}>
                {busy ? <Loader2 className="h-4 w-4 animate-spin" aria-hidden /> : null}
                {busy ? "Saving…" : "Save station"}
              </Button>
              <Button type="button" variant="outline" disabled={busy} onClick={() => setForm(null)}>
                Cancel
              </Button>
            </div>
          </form>
        </Panel>
      ) : (
        <FormStatus status={status} />
      )}

      <Panel title="All stations" description="Every station configured for this school, enabled or not.">
        {stations.loading && !stations.data ? (
          <LoadingState label="Loading stations…" />
        ) : stations.error && !stations.data ? (
          <ErrorState error={stations.error} onRetry={stations.reload} />
        ) : rows.length === 0 ? (
          <EmptyNote
            title="No stations yet"
            body="Create the first gate station, then open the gate scanner or enrol a device against it."
            action={
              <Button type="button" size="sm" onClick={() => setForm(blankForm())}>
                <Plus className="h-4 w-4" aria-hidden /> New station
              </Button>
            }
          />
        ) : (
          <ul className="grid min-w-0 gap-3 sm:grid-cols-2 xl:grid-cols-3">
            {rows.map((row, index) => {
              const id = String(pick(row, "id") ?? index);
              const enabled = pick<boolean>(row, "enabled") ?? true;
              const direction = pick<string>(row, "direction", "directionMode") ?? "BOTH";
              const operatorId = pick<string>(row, "operatorId", "operatorStaffId");
              return (
                <li
                  key={id}
                  className="flex min-w-0 flex-col gap-2 rounded-2xl border border-border/80 bg-stone-50 p-4 dark:bg-stone-900/40"
                >
                  <span className="flex items-start justify-between gap-2">
                    <span className="flex min-w-0 items-center gap-2 font-semibold">
                      <ScanLine className="h-5 w-5 shrink-0 text-emerald-700 dark:text-emerald-400" aria-hidden />
                      <span className="truncate">{String(pick(row, "name") ?? "Unnamed station")}</span>
                    </span>
                    <Badge variant={enabled ? "success" : "muted"}>
                      {enabled ? "Enabled" : "Disabled"}
                    </Badge>
                  </span>
                  <span className="flex flex-wrap gap-1.5">
                    <Badge variant="secondary">
                      {direction === "IN" ? "Check-in only" : direction === "OUT" ? "Check-out only" : "In and out"}
                    </Badge>
                    <Badge variant="outline">
                      <code title={id} className="font-mono">{shortHolderId(id)}</code>
                    </Badge>
                  </span>
                  <p className="text-xs text-muted-foreground">
                    Operator{" "}
                    {operatorId ? (
                      <code title={operatorId} className="font-mono">{shortHolderId(operatorId)}</code>
                    ) : (
                      "not set"
                    )}
                  </p>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className="mt-auto self-start"
                    onClick={() => edit(row)}
                    aria-label={`Edit station ${String(pick(row, "name") ?? id)}`}
                  >
                    Edit
                  </Button>
                </li>
              );
            })}
          </ul>
        )}
      </Panel>
    </SmartAttendanceShell>
  );
}
