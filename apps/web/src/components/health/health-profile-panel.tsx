"use client";

import { Loader2 } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { HEALTH_LIMITS, type HealthConsentStatus, type HealthProfileDto, type HealthProfileField } from "@school-kit/types";

import { Button } from "@/components/ui/button";
import { InlineAlert } from "@/components/shared/inline-alert";
import { ApiError } from "@/lib/api-client";
import { hasPermission } from "@/lib/auth/has-permission";
import { useAuth } from "@/lib/auth/use-auth";
import { getHealthProfile, saveHealthProfile } from "@/lib/health/health-api";
import { StudentSickbaySection } from "@/components/health/student-sickbay-section";
import { VaccinationsSection } from "@/components/health/vaccinations-section";

// Phase 9 / CP3.1 + #630 — one child's health profile. Owner, admin and
// Health officer only: on the Health page and as the Health tab of the
// student page (the tab itself is hidden from everyone else). The API
// enforces the same rule; this panel hides Edit without health.write.

const FIELDS: { key: HealthProfileField; label: string; hint?: string; multiline: boolean }[] = [
  { key: "allergies", label: "Allergies", multiline: true },
  { key: "conditions", label: "Conditions", multiline: true },
  { key: "medication", label: "Medication", hint: "What they take, and when.", multiline: true },
  { key: "gpClinic", label: "GP or clinic", multiline: false },
  { key: "emergencyNotes", label: "Emergency notes", hint: "What to do, and who to call, in an emergency.", multiline: true },
  { key: "bloodGroup", label: "Blood group", multiline: false },
  { key: "emergencyContactName", label: "Emergency contact name", hint: "Who to call first in an emergency.", multiline: false },
  { key: "emergencyContactPhone", label: "Emergency contact phone", multiline: false },
  { key: "emergencyContactRelationship", label: "Emergency contact relationship", hint: "For example: mother, father, uncle.", multiline: false },
  { key: "doctorNotes", label: "Doctor's notes", hint: "Notes from the child's doctor, if any.", multiline: true },
  { key: "teacherNote", label: "Safety note (staff record only)", hint: "Only the owner, admins and the health officer see this.", multiline: true },
];

const CONSENT_LABELS: Record<HealthConsentStatus, string> = {
  NOT_ASKED: "Not asked yet",
  GIVEN: "Guardian agreed",
  DECLINED: "Guardian did not agree",
};

type Values = Record<HealthProfileField, string>;

function valuesOf(p: HealthProfileDto): Values {
  return {
    allergies: p.allergies ?? "",
    conditions: p.conditions ?? "",
    medication: p.medication ?? "",
    gpClinic: p.gpClinic ?? "",
    emergencyNotes: p.emergencyNotes ?? "",
    bloodGroup: p.bloodGroup ?? "",
    emergencyContactName: p.emergencyContactName ?? "",
    emergencyContactPhone: p.emergencyContactPhone ?? "",
    emergencyContactRelationship: p.emergencyContactRelationship ?? "",
    doctorNotes: p.doctorNotes ?? "",
    teacherNote: p.teacherNote ?? "",
  };
}

function formatMoment(value: string | Date): string {
  return new Date(value).toLocaleDateString("en-NG", { day: "numeric", month: "short", year: "numeric" });
}

export function HealthProfilePanel({
  studentId,
  onLoaded,
}: {
  studentId: string;
  /** Called with each loaded record, so a page can name the child without a second read. */
  onLoaded?: (profile: HealthProfileDto) => void;
}) {
  const { permissions } = useAuth();
  const canEdit = hasPermission(permissions, "health.write");
  const canSickbay = hasPermission(permissions, "sickbay.manage");
  const [profile, setProfile] = useState<HealthProfileDto | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [editing, setEditing] = useState(false);
  const [values, setValues] = useState<Values | null>(null);
  const [consentStatus, setConsentStatus] = useState<HealthConsentStatus>("NOT_ASKED");
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setError(null);
    try {
      const loaded = await getHealthProfile(studentId);
      setProfile(loaded);
      onLoaded?.(loaded);
    } catch (e) {
      setError(e instanceof ApiError ? e.message : "Could not load the health record.");
    }
  }, [studentId, onLoaded]);

  useEffect(() => {
    void load();
  }, [load]);

  async function save(event: React.FormEvent) {
    event.preventDefault();
    if (!values) return;
    setSaving(true);
    setSaveError(null);
    try {
      setProfile(await saveHealthProfile(studentId, { ...values, consentStatus }));
      setEditing(false);
    } catch (e) {
      setSaveError(e instanceof ApiError ? e.message : "Could not save the health record.");
    } finally {
      setSaving(false);
    }
  }

  if (error) return <InlineAlert>{error}</InlineAlert>;
  if (!profile) {
    return (
      <div className="flex items-center gap-2 text-sm text-muted-foreground">
        <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" /> Loading…
      </div>
    );
  }

  const notice = (
    <div className="rounded-md border border-dashed bg-muted/30 p-3 text-sm text-muted-foreground">
      <strong className="font-medium text-foreground">Who sees this.</strong> Only the owner, admins and the health
      officer. Teachers and parents do not see this record. Every look at it is recorded.
    </div>
  );

  if (editing && values) {
    return (
      <form className="flex flex-col gap-4" onSubmit={save}>
        {notice}
        {FIELDS.map((f) => (
          <label key={f.key} className="flex flex-col gap-1 text-sm">
            <span className="font-medium">{f.label}</span>
            {f.hint && <span className="text-xs text-muted-foreground">{f.hint}</span>}
            {f.multiline ? (
              <textarea
                rows={3}
                maxLength={HEALTH_LIMITS[f.key]}
                value={values[f.key]}
                onChange={(e) => setValues({ ...values, [f.key]: e.target.value })}
                className="rounded-md border border-input bg-background p-3 text-sm"
              />
            ) : (
              <input
                maxLength={HEALTH_LIMITS[f.key]}
                value={values[f.key]}
                onChange={(e) => setValues({ ...values, [f.key]: e.target.value })}
                className="h-10 w-full max-w-sm rounded-md border border-input bg-background px-3 text-sm"
              />
            )}
          </label>
        ))}
        <label className="flex flex-col gap-1 text-sm">
          <span className="font-medium">Guardian agreed to the school keeping this health information?</span>
          <select
            value={consentStatus}
            onChange={(e) => setConsentStatus(e.target.value as HealthConsentStatus)}
            className="h-10 w-full max-w-sm rounded-md border border-input bg-background px-3 text-sm"
          >
            {(Object.keys(CONSENT_LABELS) as HealthConsentStatus[]).map((key) => (
              <option key={key} value={key}>
                {CONSENT_LABELS[key]}
              </option>
            ))}
          </select>
        </label>
        {saveError && <InlineAlert>{saveError}</InlineAlert>}
        <div className="flex flex-wrap gap-2">
          <Button type="submit" disabled={saving}>
            {saving ? "Saving…" : "Save health record"}
          </Button>
          <Button type="button" variant="outline" disabled={saving} onClick={() => setEditing(false)}>
            Cancel
          </Button>
        </div>
      </form>
    );
  }

  return (
    <div className="flex flex-col gap-4">
      {notice}
      {profile.updatedAt === null ? (
        <div className="rounded-md border border-dashed bg-muted/30 p-4 text-sm text-muted-foreground">
          Nothing recorded yet.
        </div>
      ) : (
        <dl className="grid grid-cols-1 gap-4 sm:grid-cols-2">
          {FIELDS.map((f) => (
            <div key={f.key} className={f.multiline ? "sm:col-span-2" : ""}>
              <dt className="text-xs font-medium uppercase tracking-wide text-muted-foreground">{f.label}</dt>
              <dd className="whitespace-pre-wrap break-words text-sm text-foreground">{profile[f.key] ?? "—"}</dd>
            </div>
          ))}
        </dl>
      )}
      <p className="text-sm text-muted-foreground">
        Guardian consent: <span className="font-medium text-foreground">{CONSENT_LABELS[profile.consentStatus]}</span>
      </p>
      {profile.updatedAt && (
        <p className="text-xs text-muted-foreground">
          Last changed by {profile.updatedByName ?? "staff"} on {formatMoment(profile.updatedAt)}
        </p>
      )}
      {canEdit && (
        <div>
          <Button
            onClick={() => {
              setValues(valuesOf(profile));
              setConsentStatus(profile.consentStatus);
              setEditing(true);
            }}
          >
            {profile.updatedAt === null ? "Add health record" : "Edit health record"}
          </Button>
        </div>
      )}
      {/* Phase 9 / CP3.2 */}
      <VaccinationsSection profile={profile} canEdit={canEdit} onChanged={setProfile} />
      {/* Phase 9 / CP3.3 */}
      {canSickbay && <StudentSickbaySection studentId={profile.studentId} studentName={profile.studentName} />}
    </div>
  );
}
