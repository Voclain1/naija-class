"use client";

import Link from "next/link";
import { useEffect, useState } from "react";

import {
  FINANCE_VISIBILITY_OPTIONS,
  type FinanceVisibilityGrantDto,
  type FinanceVisibilityLevel,
  type FinanceVisibilityOption,
  type FinanceVisibilitySettingsDto,
} from "@school-kit/types";

import { InlineAlert } from "@/components/shared/inline-alert";
import { Button } from "@/components/ui/button";
import { ApiError } from "@/lib/api-client";
import {
  clearFinanceVisibility,
  getFinanceVisibility,
  setFinanceVisibility,
} from "@/lib/finance/finance-visibility-api";

// Settings → Finance visibility (2026-12-19). Money figures are for the
// owner, admins and the bursar. The Principal, Head Teacher and deputies
// see no finance — not even on their dashboard — unless an admin switches
// it on here, per role or per person. A person's own setting overrides
// their role's. Every change is recorded in the audit log.
//
// Bursar (2026-12-23): figures and finance work are on by default and
// cannot be switched off here; the bursar role/person setting governs
// student-credit adjustments only — on by default, off where an admin
// sets a grant without the Student credit option.

const LEVELS: { value: FinanceVisibilityLevel; label: string; help: string }[] = [
  { value: "OFF", label: "Off", help: "No finance figures at all." },
  {
    value: "SUMMARY",
    label: "Summary only",
    help: "Dashboard counts only: how many have paid in full, how many still owe. No amounts.",
  },
  {
    value: "READ_ONLY",
    label: "Read-only figures",
    help: "Dashboard figures, debtors, invoices, payments and receipts. Cannot record, refund, adjust student credit, export or print finance lists.",
  },
  { value: "CUSTOM", label: "Selected options", help: "Only the options ticked below." },
  {
    value: "FULL",
    label: "Full",
    help: "Everything below, including recording payments, refunds and student-credit adjustments.",
  },
];

const OPTION_LABELS: Record<FinanceVisibilityOption, string> = {
  dashboard_summary: "Dashboard summary (amounts)",
  debtors: "Debtors list",
  invoices: "Invoices",
  payments: "Payments",
  receipts: "Receipts",
  reports_export: "Reports / export (includes printing finance lists)",
  record_payment: "Record payment",
  refunds: "Refunds",
  student_credit: "Student credit adjustments",
};

interface Draft {
  level: FinanceVisibilityLevel;
  options: FinanceVisibilityOption[];
}

function draftOf(grant: FinanceVisibilityGrantDto | null): Draft {
  return grant
    ? { level: grant.level, options: grant.options }
    : { level: "OFF", options: [] };
}

function GrantEditor({
  id,
  title,
  help,
  grant,
  effective,
  onSave,
  onClear,
  saving,
  locked,
}: {
  id: string;
  title: string;
  help?: string;
  grant: FinanceVisibilityGrantDto | null;
  effective?: string;
  onSave: (draft: Draft) => Promise<void>;
  onClear?: () => Promise<void>;
  saving: boolean;
  /** Owner/admin: a grant cannot change what they see, so offer no editor. */
  locked?: boolean;
}) {
  const [draft, setDraft] = useState<Draft>(() => draftOf(grant));
  useEffect(() => setDraft(draftOf(grant)), [grant]);

  return (
    <section className="space-y-3 rounded-md border bg-card p-4">
      <div>
        <h2 className="font-serif text-lg font-medium">{title}</h2>
        {help && <p className="text-sm text-muted-foreground">{help}</p>}
        {effective && <p className="text-sm text-muted-foreground">{effective}</p>}
      </div>
      {locked ? null : (
        <>
      
      <fieldset className="space-y-1">
        <legend className="sr-only">{title} finance visibility</legend>
        {LEVELS.map((level) => (
          <label key={level.value} className="flex items-start gap-2 text-sm">
            <input
              type="radio"
              className="mt-1"
              name={`fv-${id}`}
              checked={draft.level === level.value}
              onChange={() => setDraft({ ...draft, level: level.value })}
            />
            <span>
              <span className="font-medium">{level.label}</span>{" "}
              <span className="text-muted-foreground">— {level.help}</span>
            </span>
          </label>
        ))}
      </fieldset>
      {draft.level === "CUSTOM" && (
        <fieldset className="grid grid-cols-1 gap-1 sm:grid-cols-2">
          <legend className="sr-only">{title} options</legend>
          {FINANCE_VISIBILITY_OPTIONS.map((option) => (
            <label key={option} className="flex items-start gap-2 text-sm">
              <input
                type="checkbox"
                className="mt-1"
                checked={draft.options.includes(option)}
                onChange={(e) =>
                  setDraft({
                    ...draft,
                    options: e.target.checked
                      ? [...draft.options, option]
                      : draft.options.filter((o) => o !== option),
                  })
                }
              />
              <span>{OPTION_LABELS[option]}</span>
            </label>
          ))}
        </fieldset>
      )}
      {draft.level === "CUSTOM" && draft.options.length === 0 && (
        <p className="text-sm text-muted-foreground">
          Tick at least one option, or choose Off — selected options with nothing ticked
          would show no finance at all.
        </p>
      )}
      <div className="flex flex-wrap gap-2">
        <Button
          size="sm"
          disabled={saving || (draft.level === "CUSTOM" && draft.options.length === 0)}
          onClick={() => void onSave(draft)}
        >
          {saving ? "Saving…" : "Save"}
        </Button>
        {grant && onClear && (
          <Button size="sm" variant="outline" disabled={saving} onClick={() => void onClear()}>
            Use default
          </Button>
        )}
      </div>
        </>
      )}
    </section>
  );
}

export default function FinanceVisibilitySettingsPage() {
  const [settings, setSettings] = useState<FinanceVisibilitySettingsDto | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const [personSearch, setPersonSearch] = useState("");

  useEffect(() => {
    getFinanceVisibility()
      .then(setSettings)
      .catch((e: unknown) =>
        setError(e instanceof ApiError ? e.message : "Could not load finance visibility."),
      );
  }, []);

  async function run(action: () => Promise<FinanceVisibilitySettingsDto>) {
    setSaving(true);
    setError(null);
    setSaved(false);
    try {
      setSettings(await action());
      setSaved(true);
    } catch (e) {
      setError(e instanceof ApiError ? e.message : "Could not save.");
    } finally {
      setSaving(false);
    }
  }

  const personQuery = personSearch.trim().toLowerCase();
  const visiblePeople = (settings?.people ?? []).filter(
    (person) =>
      !personQuery ||
      person.name.toLowerCase().includes(personQuery) ||
      person.roleKeys.some((role) => role.toLowerCase().includes(personQuery)),
  );

  return (
    <div className="mx-auto max-w-3xl space-y-6">
      <Link href="/settings" className="text-sm text-primary hover:underline">
        ← Settings
      </Link>
      <div className="space-y-1">
        <h1 className="font-serif text-2xl font-semibold">Finance visibility</h1>
        <p className="text-sm text-muted-foreground">
          Money figures are for the owner, admins and the bursar. The Principal, Head Teacher
          and deputies see no finance — not even on their dashboard — unless you switch it on
          here. For the bursar, this setting only controls student-credit adjustments, which
          are on by default. Set it for a whole role, or for one person; a person&apos;s own setting
          overrides their role&apos;s. Changes are recorded in the audit log and apply at once.
        </p>
      </div>
      {error && <InlineAlert>{error}</InlineAlert>}
      {saved && <p className="text-sm text-emerald-800 dark:text-emerald-300">Saved.</p>}
      {!settings ? (
        <p className="text-sm text-muted-foreground">Loading…</p>
      ) : (
        <>
          <h2 className="font-serif text-xl font-medium">By role</h2>
          {settings.roles.map((role) => (
            <GrantEditor
              key={role.roleKey}
              id={`role-${role.roleKey}`}
              title={role.label}
              help={
                role.roleKey === "bursar"
                  ? "The bursar always sees figures and does finance work. This only controls student-credit adjustments: on by default — choose Off, or Selected options without Student credit adjustments ticked, to turn them off. Use default restores them."
                  : undefined
              }
              grant={role.grant}
              saving={saving}
              onSave={(draft) =>
                run(() =>
                  setFinanceVisibility({
                    subjectType: "ROLE",
                    roleKey: role.roleKey,
                    level: draft.level,
                    options: draft.options,
                  }),
                )
              }
              onClear={() =>
                run(() => clearFinanceVisibility({ subjectType: "ROLE", roleKey: role.roleKey }))
              }
            />
          ))}
          <h2 className="font-serif text-xl font-medium">By person</h2>
          <p className="text-sm text-muted-foreground">
            A person&apos;s setting overrides their role&apos;s — including switching finance
            off for one person while their role stays on. The owner and admins always see
            figures and cannot be switched off here. The bursar always sees figures too; a
            bursar&apos;s setting here only switches their student-credit adjustments off or on.
          </p>
          <label className="grid max-w-md gap-1 text-sm">
            Find a person
            <input
              type="search"
              value={personSearch}
              onChange={(e) => setPersonSearch(e.target.value)}
              placeholder="Name or role, e.g. bursar"
              className="h-10 rounded-md border border-input bg-background px-3 text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            />
          </label>
          {visiblePeople.length === 0 && (
            <p className="text-sm text-muted-foreground">
              No one matches “{personSearch.trim()}”. Clear the search to see everyone.
            </p>
          )}
          {visiblePeople.map((person) => (
            <GrantEditor
              key={person.id}
              id={`person-${person.id}`}
              title={person.name}
              help={person.roleKeys.join(", ")}
              effective={
                person.isDefaultFinanceViewer
                  ? person.roleKeys.includes("bursar") &&
                    !person.roleKeys.some((role) => role === "owner" || role === "admin")
                    ? "Always sees figures. Student-credit adjustments are on unless switched off here."
                    : "Always sees figures (owner/admin/bursar)."
                  : `Currently: ${LEVELS.find((l) => l.value === person.effectiveLevel)?.label ?? person.effectiveLevel}${person.grant ? " (own setting)" : " (from role)"}.`
              }
              grant={person.grant}
              saving={saving}
              locked={person.roleKeys.some((role) => role === "owner" || role === "admin")}
              onSave={(draft) =>
                run(() =>
                  setFinanceVisibility({
                    subjectType: "USER",
                    userId: person.id,
                    level: draft.level,
                    options: draft.options,
                  }),
                )
              }
              onClear={() =>
                run(() => clearFinanceVisibility({ subjectType: "USER", userId: person.id }))
              }
            />
          ))}
        </>
      )}
    </div>
  );
}
