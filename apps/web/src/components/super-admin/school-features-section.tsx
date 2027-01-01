"use client";

import { Loader2 } from "lucide-react";
import { useEffect, useState } from "react";
import { toast } from "sonner";

import {
  PLAN_LABELS,
  PLAN_STUDENT_CAPS,
  PLATFORM_ADMIN_STUDENT_CAP_MAX,
  SCHOOL_PLANS,
  studentCapFor,
  type PlatformAdminSchoolDto,
  type PlatformAdminSetPlanInput,
  type PlatformAdminSetPlanResponse,
  type PlatformAdminSetPioneerInput,
  type PlatformAdminSetPioneerResponse,
  FEATURE_KEYS,
  FEATURE_LABELS,
  type FeatureKey,
  type PlatformAdminSetFeatureInput,
  type PlatformAdminSetFeatureResponse,
  type PlatformAdminSetSmartImportInput,
  type PlatformAdminSetSmartImportResponse,
  type PlatformAdminDecideSmsSenderInput,
  type PlatformAdminDecideSmsSenderResponse,
  type SchoolPlan,
} from "@school-kit/types";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { ApiError, proxyFetch } from "@/lib/api-client";

import { ASSISTANT_SECTION_KEYS } from "./assistant-activation-section";

// Two sections of the school's Manage dialog (2026-10-11).
//
// Smart Student Import's own switch, in the school's Manage
// dialog. Turning it on asks first, because it is the one feature that sends
// children's names to the model, and docs/modules/smart-student-import.md
// says no school should use it before the real-register accuracy check.
// Turning it off does not ask.
export function SmartImportSection({
  school,
  onChanged,
}: {
  school: PlatformAdminSchoolDto;
  onChanged: (patch: Partial<PlatformAdminSchoolDto>) => void;
}) {
  const [busy, setBusy] = useState(false);

  async function set(next: boolean) {
    if (
      next &&
      !window.confirm(
        `Turn on Smart Import for ${school.name}? Photographed registers, with children's names, will be sent to the AI provider to be read. It is in beta: the school is told it can make mistakes, and agrees before its first scan.`,
      )
    ) {
      return;
    }
    setBusy(true);
    try {
      const payload: PlatformAdminSetSmartImportInput = { smartImportEnabled: next };
      const res = await proxyFetch<PlatformAdminSetSmartImportResponse>(
        `/api/platform-admin/schools/${school.schoolId}/smart-import`,
        { method: "PATCH", body: JSON.stringify(payload) },
      );
      onChanged({ smartImportEnabled: res.smartImportEnabled });
      toast.success(
        res.smartImportEnabled ? `Smart Import is on for ${school.name}.` : `Smart Import is off for ${school.name}.`,
      );
    } catch (err) {
      toast.error(err instanceof ApiError ? err.message : "Could not update Smart Import.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="flex flex-col gap-3 border-t pt-4" aria-labelledby="manage-smart-import">
      <h3 id="manage-smart-import" className="flex items-center gap-2 font-medium">
        Smart Import
        <Badge variant="warning">Beta</Badge>
        <Badge variant={school.smartImportEnabled ? "success" : "muted"}>
          {school.smartImportEnabled ? "On" : "Off"}
        </Badge>
      </h3>
      <p className="text-sm text-muted-foreground">
        Lets the school photograph a class register and have it read into student records. In beta:
        results are under Smart Import results on the dashboard.
        {school.smartImportEnabled && !school.aiEnabled
          ? " AI is off for this school, so nothing can be read until AI is on too."
          : ""}
      </p>
      <Button
        type="button"
        variant="outline"
        className="self-start"
        disabled={busy}
        onClick={() => void set(!school.smartImportEnabled)}
      >
        {busy ? <Loader2 className="mr-1 h-4 w-4 animate-spin" /> : null}
        {school.smartImportEnabled ? "Turn off" : "Turn on"}
      </Button>
    </section>
  );
}

// Feature switches (2026-11-06, docs/modules/feature-switches.md). One row per
// key in FEATURE_KEYS, each off until the operator turns it on. Turning one ON
// asks first: these switches gate features that are being piloted, and the
// owner approves each pilot. Turning one off does not ask. The API's
// FEATURES_DISABLED variable can still keep a switched-on feature off; this
// section does not show it, as the AI section does not show AI_ENABLED.
//
// The SchoolKit Assistant's six switches are not listed here: they have their
// own section (assistant-activation-section.tsx), which also shows whether
// each one is actually working.
export function FeatureSwitchesSection({
  school,
  onChanged,
}: {
  school: PlatformAdminSchoolDto;
  onChanged: (patch: Partial<PlatformAdminSchoolDto>) => void;
}) {
  const [busyKey, setBusyKey] = useState<FeatureKey | null>(null);

  async function set(key: FeatureKey, next: boolean) {
    const label = FEATURE_LABELS[key];
    if (
      next &&
      !window.confirm(
        `Turn on ${label} for ${school.name}? It is a pilot feature: only turn it on for a school the owner has approved for the pilot.`,
      )
    ) {
      return;
    }
    setBusyKey(key);
    try {
      const payload: PlatformAdminSetFeatureInput = { key, enabled: next };
      const res = await proxyFetch<PlatformAdminSetFeatureResponse>(
        `/api/platform-admin/schools/${school.schoolId}/features`,
        { method: "PATCH", body: JSON.stringify(payload) },
      );
      onChanged({ featureSwitches: res.featureSwitches });
      toast.success(`${label} is ${res.featureSwitches[key] ? "on" : "off"} for ${school.name}.`);
    } catch (err) {
      toast.error(err instanceof ApiError ? err.message : `Could not update ${label}.`);
    } finally {
      setBusyKey(null);
    }
  }

  return (
    <section className="flex flex-col gap-3 border-t pt-4" aria-labelledby="manage-feature-switches">
      <h3 id="manage-feature-switches" className="font-medium">
        Pilot features
      </h3>
      <p className="text-sm text-muted-foreground">
        Features being piloted with a few schools. Each is off until you turn it on here.
      </p>
      <ul className="flex flex-col gap-2">
        {FEATURE_KEYS.filter((key) => !ASSISTANT_SECTION_KEYS.includes(key)).map((key) => {
          const on = school.featureSwitches[key];
          return (
            <li key={key} className="flex flex-wrap items-center gap-2">
              <span className="text-sm">{FEATURE_LABELS[key]}</span>
              <Badge variant={on ? "success" : "muted"}>{on ? "On" : "Off"}</Badge>
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={busyKey !== null}
                aria-label={`${on ? "Turn off" : "Turn on"} ${FEATURE_LABELS[key]}`}
                onClick={() => void set(key, !on)}
              >
                {busyKey === key ? <Loader2 className="mr-1 h-4 w-4 animate-spin" /> : null}
                {on ? "Turn off" : "Turn on"}
              </Button>
            </li>
          );
        })}
      </ul>
    </section>
  );
}

// The school's plan and, for a deal, its own student cap
// (docs/modules/plans.md D1). Saving asks first when the school already has
// more students on the roll than the new cap, so a downgrade is never
// accidental.
export function PlanSection({
  school,
  onChanged,
}: {
  school: PlatformAdminSchoolDto;
  onChanged: (patch: Partial<PlatformAdminSchoolDto>) => void;
}) {
  const [plan, setPlan] = useState<SchoolPlan>(school.plan);
  const [override, setOverride] = useState(school.studentCapOverride?.toString() ?? "");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    setPlan(school.plan);
    setOverride(school.studentCapOverride?.toString() ?? "");
  }, [school.schoolId, school.plan, school.studentCapOverride]);

  const trimmed = override.replace(/[,\s]/g, "");
  const overrideValue = trimmed === "" ? null : /^\d+$/.test(trimmed) ? Number(trimmed) : NaN;
  const overrideValid =
    overrideValue === null ||
    (Number.isInteger(overrideValue) && overrideValue > 0 && overrideValue <= PLATFORM_ADMIN_STUDENT_CAP_MAX);
  const newCap = overrideValid ? studentCapFor(plan, overrideValue) : null;
  const unchanged = plan === school.plan && overrideValue === school.studentCapOverride;

  async function save() {
    if (!overrideValid) return;
    if (
      newCap !== null &&
      school.studentsOnRoll > newCap &&
      !window.confirm(
        `${school.name} has ${school.studentsOnRoll} students on the roll, more than ${newCap}. Save anyway?`,
      )
    ) {
      return;
    }
    setBusy(true);
    try {
      const payload: PlatformAdminSetPlanInput = { plan, studentCapOverride: overrideValue };
      const res = await proxyFetch<PlatformAdminSetPlanResponse>(
        `/api/platform-admin/schools/${school.schoolId}/plan`,
        { method: "PATCH", body: JSON.stringify(payload) },
      );
      onChanged({ plan: res.plan, studentCapOverride: res.studentCapOverride, studentCap: res.studentCap });
      toast.success(`${school.name} is on the ${PLAN_LABELS[res.plan]} plan.`);
    } catch (err) {
      toast.error(err instanceof ApiError ? err.message : "Could not save the plan.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="flex flex-col gap-3 border-t pt-4" aria-labelledby="manage-plan">
      <h3 id="manage-plan" className="font-medium">
        Plan
      </h3>
      <p className="text-sm text-muted-foreground">
        {school.studentsOnRoll.toLocaleString("en-NG")} students on the roll
        {school.studentCap === null
          ? ", no limit."
          : ` of ${school.studentCap.toLocaleString("en-NG")}.`}{" "}
        Nothing bills, and the limit only blocks once enforcement is switched on for everyone.
      </p>
      <div className="flex flex-wrap items-end gap-2">
        <div className="flex flex-col gap-1.5">
          <Label htmlFor="school-plan">Plan</Label>
          <select
            id="school-plan"
            value={plan}
            onChange={(e) => setPlan(e.target.value as SchoolPlan)}
            className="h-9 rounded-md border border-input bg-background px-3 text-sm"
          >
            {SCHOOL_PLANS.map((p) => (
              <option key={p} value={p}>
                {PLAN_LABELS[p]}
                {PLAN_STUDENT_CAPS[p] === null ? " (by agreement)" : ` (up to ${PLAN_STUDENT_CAPS[p]!.toLocaleString("en-NG")})`}
              </option>
            ))}
          </select>
        </div>
        <div className="flex flex-col gap-1.5">
          <Label htmlFor="school-cap-override">Own student limit</Label>
          <Input
            id="school-cap-override"
            inputMode="numeric"
            value={override}
            onChange={(e) => setOverride(e.target.value)}
            placeholder="The plan's"
            className="w-36"
          />
        </div>
        <Button type="button" disabled={busy || !overrideValid || unchanged} onClick={() => void save()}>
          {busy ? <Loader2 className="mr-1 h-4 w-4 animate-spin" /> : null}
          Save plan
        </Button>
      </div>
      {!overrideValid ? (
        <p className="text-sm text-destructive">
          Enter a whole number of students, up to {PLATFORM_ADMIN_STUDENT_CAP_MAX.toLocaleString("en-NG")}, or leave it blank.
        </p>
      ) : null}
    </section>
  );
}

// Pioneer status (Phase A), directly after Plan: commercial status together.
// Deliberately NOT inside Pilot features (pioneer is a dated status on the
// school, not a switch) and NOT merged into the early-access marker row in
// SchoolSwitchesSection (that marker is inert; this one entitles HR and
// Branches on the Free plan). The manual `hr`/`branches` pilot switches stay
// independent grants, so this section names them when they are also on:
// ending pioneer does not switch them off.
const fmtPioneerDate = (iso: string) =>
  new Date(iso).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" });

export function PioneerSection({
  school,
  onChanged,
}: {
  school: PlatformAdminSchoolDto;
  onChanged: (patch: Partial<PlatformAdminSchoolDto>) => void;
}) {
  const [endsDate, setEndsDate] = useState("");
  const [lockedPlan, setLockedPlan] = useState("");
  const [lockedPrice, setLockedPrice] = useState("");
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState<PlatformAdminSetPioneerInput["action"] | null>(null);

  useEffect(() => {
    // Stored ends are end-of-day Lagos instants (22:59 UTC), so the UTC
    // date part is the day the operator picked.
    setEndsDate(school.pioneerEndsAt ? school.pioneerEndsAt.slice(0, 10) : "");
    setReason("");
  }, [school.schoolId, school.pioneerGrantedAt, school.pioneerEndsAt]);

  const manualGrants = [
    school.featureSwitches.hr ? "HR core" : null,
    school.featureSwitches.branches ? "Branches" : null,
  ].filter((label): label is string => label !== null);
  const reasonReady = reason.trim().length >= 3;

  async function send(action: PlatformAdminSetPioneerInput["action"]) {
    if (action === "end" || action === "revoke") {
      const verb = action === "end" ? "End pioneer for" : "Revoke pioneer for";
      if (
        !window.confirm(
          `${verb} ${school.name}? HR and Branches stay on only if the school is on a paid plan or the manual pilot switch is on.`,
        )
      ) {
        return;
      }
    }
    setBusy(action);
    try {
      const payload: PlatformAdminSetPioneerInput =
        action === "mark"
          ? {
              action,
              // End of the chosen day in Lagos (UTC+1, no daylight saving),
              // sent as an explicit instant — never a bare date.
              endsAt: endsDate ? new Date(`${endsDate}T23:59:59.999+01:00`).toISOString() : null,
              ...(lockedPlan ? { lockedPlan: lockedPlan as PlatformAdminSetPioneerInput["lockedPlan"] } : {}),
              ...(lockedPrice ? { lockedPricePerTermKobo: Math.round(Number(lockedPrice) * 100) } : {}),
            }
          : { action, reason: reason.trim() };
      const res = await proxyFetch<PlatformAdminSetPioneerResponse>(
        `/api/platform-admin/schools/${school.schoolId}/pioneer`,
        { method: "PATCH", body: JSON.stringify(payload) },
      );
      onChanged({
        pioneerGrantedAt: res.pioneerGrantedAt,
        pioneerEndsAt: res.pioneerEndsAt,
        pioneerActive: res.pioneerActive,
      });
      setReason("");
      toast.success(
        action === "mark"
          ? `${school.name} is a pioneer school${res.pioneerEndsAt ? ` until ${fmtPioneerDate(res.pioneerEndsAt)}` : ""}.`
          : action === "end"
            ? `Pioneer ended for ${school.name}.`
            : `Pioneer revoked for ${school.name}.`,
      );
    } catch (err) {
      toast.error(err instanceof ApiError ? err.message : "Could not update pioneer status.");
    } finally {
      setBusy(null);
    }
  }

  const state = !school.pioneerGrantedAt
    ? "Not a pioneer school. Marking it pioneer switches HR and Branches on while it stays on the Free plan."
    : school.pioneerActive
      ? `Pioneer since ${fmtPioneerDate(school.pioneerGrantedAt)}${school.pioneerEndsAt ? `, ends ${fmtPioneerDate(school.pioneerEndsAt)}` : ", open-ended"}. HR and Branches are on while pioneer is active.`
      : `Pioneer since ${fmtPioneerDate(school.pioneerGrantedAt)}, ended ${school.pioneerEndsAt ? fmtPioneerDate(school.pioneerEndsAt) : ""}. HR and Branches now need a paid plan or the manual pilot switch.`;

  return (
    <section className="flex flex-col gap-3 border-t pt-4" aria-labelledby="manage-pioneer">
      <h3 id="manage-pioneer" className="flex items-center gap-2 font-medium">
        Pioneer
        <Badge variant={school.pioneerActive ? "success" : "muted"}>
          {school.pioneerActive ? "Active" : school.pioneerGrantedAt ? "Ended" : "No"}
        </Badge>
      </h3>
      <p className="text-sm text-muted-foreground">
        {state} Separate from the early-access marker, which switches nothing on.
        {manualGrants.length > 0
          ? ` Manual grant also on: ${manualGrants.join(" and ")} (Pilot features below) — ending pioneer will not switch ${manualGrants.length === 1 ? "it" : "them"} off.`
          : ""}
      </p>
      <div className="flex flex-wrap items-end gap-2">
        <div className="flex flex-col gap-1.5">
          <Label htmlFor="pioneer-ends-date">Pioneer end date (optional)</Label>
          <Input
            id="pioneer-ends-date"
            type="date"
            value={endsDate}
            onChange={(e) => setEndsDate(e.target.value)}
            className="w-44"
          />
        </div>
        <div className="flex flex-col gap-1.5">
          <Label htmlFor="pioneer-locked-plan">Locked plan</Label>
          <Input id="pioneer-locked-plan" value={lockedPlan} onChange={(e)=>setLockedPlan(e.target.value.toUpperCase())} placeholder="STARTER" className="w-36" />
        </div>
        <div className="flex flex-col gap-1.5">
          <Label htmlFor="pioneer-locked-price">Locked ₦ / term</Label>
          <Input id="pioneer-locked-price" type="number" min="0" value={lockedPrice} onChange={(e)=>setLockedPrice(e.target.value)} placeholder="45000" className="w-36" />
        </div>
        <Button type="button" disabled={busy !== null} onClick={() => void send("mark")}>
          {busy === "mark" ? <Loader2 className="mr-1 h-4 w-4 animate-spin" /> : null}
          {school.pioneerActive
            ? "Save end date"
            : school.pioneerGrantedAt
              ? "Mark as pioneer again"
              : "Mark as pioneer"}
        </Button>
      </div>
      {school.pioneerGrantedAt ? (
        <>
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="pioneer-reason">Reason for ending or revoking</Label>
            <Input
              id="pioneer-reason"
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              placeholder="Recorded in the audit history"
            />
          </div>
          <div className="flex flex-wrap gap-2">
            {school.pioneerActive ? (
              <Button
                type="button"
                variant="outline"
                disabled={busy !== null || !reasonReady}
                onClick={() => void send("end")}
              >
                {busy === "end" ? <Loader2 className="mr-1 h-4 w-4 animate-spin" /> : null}
                End now
              </Button>
            ) : null}
            <Button
              type="button"
              variant="outline"
              disabled={busy !== null || !reasonReady}
              onClick={() => void send("revoke")}
            >
              {busy === "revoke" ? <Loader2 className="mr-1 h-4 w-4 animate-spin" /> : null}
              Revoke
            </Button>
          </div>
          {!reasonReady ? (
            <p className="text-sm text-muted-foreground">
              Write a short reason first — ending or revoking pioneer is recorded with it.
            </p>
          ) : null}
        </>
      ) : null}
    </section>
  );
}

// The school's own SMS sender name (docs/modules/school-identity.md slice 2).
// The school asks in its settings; the operator submits the name through
// SchoolKit's Termii account with the school's CAC documents, then records here
// what the networks decided. Only a REQUESTED name can be decided.
export function SmsSenderSection({
  school,
  onChanged,
}: {
  school: PlatformAdminSchoolDto;
  onChanged: (patch: Partial<PlatformAdminSchoolDto>) => void;
}) {
  const [busy, setBusy] = useState<PlatformAdminDecideSmsSenderInput["decision"] | null>(null);

  async function decide(decision: PlatformAdminDecideSmsSenderInput["decision"]) {
    const verb = decision === "APPROVED" ? "approved" : "rejected";
    if (!window.confirm(`Record that the networks ${verb} "${school.smsSenderId}" for ${school.name}?`)) return;
    setBusy(decision);
    try {
      const payload: PlatformAdminDecideSmsSenderInput = { decision };
      const res = await proxyFetch<PlatformAdminDecideSmsSenderResponse>(
        `/api/platform-admin/schools/${school.schoolId}/sms-sender`,
        { method: "PATCH", body: JSON.stringify(payload) },
      );
      onChanged({ smsSenderId: res.senderId, smsSenderStatus: res.status });
      toast.success(
        res.status === "APPROVED"
          ? `${school.name}'s SMS now go out as ${res.senderId}.`
          : `Recorded that ${res.senderId} was not approved.`,
      );
    } catch (err) {
      toast.error(err instanceof ApiError ? err.message : "Could not record the decision.");
    } finally {
      setBusy(null);
    }
  }

  const statusBadge: Record<PlatformAdminSchoolDto["smsSenderStatus"], { label: string; variant: "success" | "warning" | "destructive" | "muted" }> = {
    NONE: { label: "None", variant: "muted" },
    REQUESTED: { label: "Waiting", variant: "warning" },
    APPROVED: { label: "Approved", variant: "success" },
    REJECTED: { label: "Not approved", variant: "destructive" },
  };
  const badge = statusBadge[school.smsSenderStatus];

  return (
    <section className="flex flex-col gap-3 border-t pt-4" aria-labelledby="manage-sms-sender">
      <h3 id="manage-sms-sender" className="flex items-center gap-2 font-medium">
        SMS sender name
        <Badge variant={badge.variant}>{badge.label}</Badge>
      </h3>
      {school.smsSenderId ? (
        <p className="text-sm text-muted-foreground">
          The school asked to send as <span className="font-mono text-foreground">{school.smsSenderId}</span>.
          {school.smsSenderStatus === "REQUESTED"
            ? " Collect its CAC certificate and request letter, submit the name through Termii, then record the networks' decision."
            : ""}
        </p>
      ) : (
        <p className="text-sm text-muted-foreground">
          The school has not asked for one. Its SMS go out under SchoolKit&apos;s name.
        </p>
      )}
      {school.smsSenderStatus === "REQUESTED" ? (
        <div className="flex gap-2">
          <Button type="button" variant="outline" disabled={busy !== null} onClick={() => void decide("APPROVED")}>
            {busy === "APPROVED" ? <Loader2 className="mr-1 h-4 w-4 animate-spin" /> : null}
            Approved
          </Button>
          <Button type="button" variant="outline" disabled={busy !== null} onClick={() => void decide("REJECTED")}>
            {busy === "REJECTED" ? <Loader2 className="mr-1 h-4 w-4 animate-spin" /> : null}
            Not approved
          </Button>
        </div>
      ) : null}
    </section>
  );
}
