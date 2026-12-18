"use client";

/**
 * Smart Attendance — enrolled devices.
 * Enrolment returns a device key exactly once. It is shown once, never
 * stored in the browser, and cannot be recovered — revoke and re-enrol
 * if it is lost.
 */

import { useState, type FormEvent } from "react";
import { Copy, KeyRound, Loader2, Plus, ShieldOff } from "lucide-react";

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
  asArray,
  errMsg,
  pick,
  selectCls,
  useAsync,
  type FormStatusState,
} from "@/components/smart-attendance/workspace";
import {
  enrollDevice,
  listDevices,
  listStations,
  revokeDevice,
} from "@/lib/smart-attendance/smart-attendance-api";
import { formatTimeLagos, shortHolderId } from "@/lib/smart-attendance/logic";

export default function SmartAttendanceDevicesPage() {
  const devices = useAsync(() => listDevices(), []);
  const stations = useAsync(() => listStations(false), []);
  const [stationId, setStationId] = useState("");
  const [label, setLabel] = useState("");
  const [busy, setBusy] = useState(false);
  const [revokingId, setRevokingId] = useState<string | null>(null);
  const [status, setStatus] = useState<FormStatusState>(null);
  const [issuedKey, setIssuedKey] = useState<{ label: string; key: string } | null>(null);
  const [copied, setCopied] = useState(false);

  const rows = asArray(devices.data);
  const stationRows = asArray(stations.data);

  async function enroll(event: FormEvent) {
    event.preventDefault();
    if (!stationId) {
      setStatus({ kind: "error", text: "Choose the station this device will scan for." });
      return;
    }
    if (!label.trim()) {
      setStatus({ kind: "error", text: "Give the device a label, e.g. “Gate tablet 1”." });
      return;
    }
    setBusy(true);
    setStatus(null);
    setIssuedKey(null);
    setCopied(false);
    try {
      const result = await enrollDevice(stationId, label.trim());
      const key = pick<string>(result, "deviceKey", "key", "secret");
      if (key) {
        setIssuedKey({ label: label.trim(), key });
      } else {
        setStatus({
          kind: "ok",
          text: "Device enrolled. No key was returned in the response — if the device asks for one, revoke it and enrol again.",
        });
      }
      setLabel("");
      devices.reload();
    } catch (err) {
      setStatus({ kind: "error", text: errMsg(err) });
    } finally {
      setBusy(false);
    }
  }

  async function revoke(id: string, deviceLabel: string) {
    setRevokingId(id);
    setStatus(null);
    try {
      await revokeDevice(id);
      setStatus({
        kind: "ok",
        text: `“${deviceLabel}” revoked. It can no longer submit scans; enrol again to issue a fresh key.`,
      });
      devices.reload();
    } catch (err) {
      setStatus({ kind: "error", text: errMsg(err) });
    } finally {
      setRevokingId(null);
    }
  }

  async function copyKey() {
    if (!issuedKey) return;
    try {
      await navigator.clipboard.writeText(issuedKey.key);
      setCopied(true);
    } catch {
      setCopied(false);
      setStatus({
        kind: "error",
        text: "Copy failed in this browser — select the key text and copy it manually before leaving this page.",
      });
    }
  }

  return (
    <SmartAttendanceShell
      active="devices"
      title="Devices"
      subtitle="Tablets and phones enrolled to scan for a station, including offline capture where enabled. Each device holds its own key."
    >
      {issuedKey ? (
        <section
          aria-label="New device key"
          className="min-w-0 rounded-2xl border-2 border-amber-400 bg-amber-50 p-5 shadow-sm dark:border-amber-600 dark:bg-amber-950/40"
        >
          <h2 className="flex items-center gap-2 font-semibold">
            <KeyRound className="h-5 w-5 text-amber-700 dark:text-amber-400" aria-hidden />
            Device key for “{issuedKey.label}” — shown once
          </h2>
          <p className="mt-1 max-w-prose text-sm text-muted-foreground">
            Enter this key on the device now. It is <strong>not stored</strong> in
            this browser and cannot be shown again. If it is lost, revoke the
            device below and enrol it again for a fresh key. Treat it like a
            password — anyone holding it can submit scans for its station.
          </p>
          <div className="mt-3 flex min-w-0 flex-col gap-2 sm:flex-row">
            <code className="min-w-0 flex-1 break-all rounded-xl bg-white px-3.5 py-3 font-mono text-sm ring-1 ring-inset ring-amber-300 dark:bg-stone-900 dark:ring-amber-800">
              {issuedKey.key}
            </code>
            <Button type="button" onClick={copyKey} className="shrink-0">
              <Copy className="h-4 w-4" aria-hidden />
              {copied ? "Copied" : "Copy key"}
            </Button>
          </div>
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="mt-3"
            onClick={() => {
              setIssuedKey(null);
              setCopied(false);
            }}
          >
            I have entered it on the device — hide it
          </Button>
        </section>
      ) : null}

      <Panel
        title="Enrol a device"
        description="Bind a tablet or phone to a station. Enrolment issues a one-time device key."
      >
        <form onSubmit={enroll} className="flex min-w-0 flex-col gap-4">
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label="Station" htmlFor="device-station">
              <select
                id="device-station"
                className={selectCls}
                value={stationId}
                onChange={(e) => setStationId(e.target.value)}
                disabled={busy || stations.loading}
                required
              >
                <option value="">
                  {stations.loading ? "Loading stations…" : "Choose a station"}
                </option>
                {stationRows.map((station, index) => {
                  const id = String(pick(station, "id") ?? index);
                  return (
                    <option key={id} value={id}>
                      {String(pick(station, "name") ?? shortHolderId(id))}
                    </option>
                  );
                })}
              </select>
            </Field>
            <Field label="Device label" htmlFor="device-label" hint="How gate staff will recognise it in this list.">
              <Input
                id="device-label"
                value={label}
                onChange={(e) => setLabel(e.target.value)}
                placeholder="e.g. Gate tablet 1"
                disabled={busy}
                required
              />
            </Field>
          </div>
          {stations.error ? (
            <ErrorState error={stations.error} onRetry={stations.reload} title="Could not load stations" />
          ) : stationRows.length === 0 && !stations.loading ? (
            <p className="text-sm text-muted-foreground">
              No stations exist yet — create one under Stations before enrolling a device.
            </p>
          ) : null}
          <FormStatus status={status} />
          <div>
            <Button type="submit" disabled={busy || stationRows.length === 0}>
              {busy ? <Loader2 className="h-4 w-4 animate-spin" aria-hidden /> : <Plus className="h-4 w-4" aria-hidden />}
              {busy ? "Enrolling…" : "Enrol device"}
            </Button>
          </div>
        </form>
      </Panel>

      <Panel title="Enrolled devices" description="Revoking is immediate and permanent for that key. History the device already submitted is kept.">
        {devices.loading && !devices.data ? (
          <LoadingState label="Loading devices…" />
        ) : devices.error && !devices.data ? (
          <ErrorState error={devices.error} onRetry={devices.reload} />
        ) : rows.length === 0 ? (
          <EmptyNote
            title="No devices enrolled"
            body="The web gate scanner works without a device. Enrol one when a tablet or phone needs to scan — especially for offline capture."
          />
        ) : (
          <ul className="grid min-w-0 gap-3 sm:grid-cols-2 xl:grid-cols-3">
            {rows.map((row, index) => {
              const id = String(pick(row, "id") ?? index);
              const deviceLabel = String(pick(row, "label", "name") ?? "Unnamed device");
              const revoked = Boolean(pick<string>(row, "revokedAt"));
              const createdAt = pick<string>(row, "createdAt");
              const stationRef = pick<string>(row, "stationId");
              return (
                <li
                  key={id}
                  className="flex min-w-0 flex-col gap-2 rounded-2xl border border-border/80 bg-stone-50 p-4 dark:bg-stone-900/40"
                >
                  <span className="flex items-start justify-between gap-2">
                    <span className="min-w-0 truncate font-semibold">{deviceLabel}</span>
                    <Badge variant={revoked ? "destructive" : "success"}>
                      {revoked ? "Revoked" : "Active"}
                    </Badge>
                  </span>
                  <p className="text-xs text-muted-foreground">
                    Station{" "}
                    {stationRef ? (
                      <code title={stationRef} className="font-mono">{shortHolderId(stationRef)}</code>
                    ) : (
                      "—"
                    )}
                    {" · "}
                    {createdAt ? `enrolled ${formatTimeLagos(createdAt)}` : ""}
                  </p>
                  {!revoked ? (
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      className="mt-auto self-start text-rose-700 hover:bg-rose-50 dark:text-rose-400 dark:hover:bg-rose-950/40"
                      disabled={revokingId === id}
                      onClick={() => revoke(id, deviceLabel)}
                      aria-label={`Revoke device ${deviceLabel}`}
                    >
                      {revokingId === id ? (
                        <Loader2 className="h-4 w-4 animate-spin" aria-hidden />
                      ) : (
                        <ShieldOff className="h-4 w-4" aria-hidden />
                      )}
                      {revokingId === id ? "Revoking…" : "Revoke"}
                    </Button>
                  ) : null}
                </li>
              );
            })}
          </ul>
        )}
      </Panel>
    </SmartAttendanceShell>
  );
}
