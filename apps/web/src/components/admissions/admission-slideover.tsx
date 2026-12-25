"use client";

// Admissions slideover (P1, wave 2): applicant and guardian facts, desired
// class, the documents checklist with % complete, and the same Decision
// actions as the full page — without leaving the review queue. One
// application is lazy-loaded from GET /admissions/applications/:id, which
// the API gates to admission.read roles; the checklist (labels, presence,
// %) is computed server-side so deputies see what is missing, while
// opening a document stays owner/admin/Admissions-officer through the
// audited signed-link route, exactly as on the full page.

import { Check, Loader2, X } from "lucide-react";
import Link from "next/link";
import { useCallback, useEffect, useRef, useState } from "react";

import {
  ADMISSION_STATUS_LABEL,
  formatSickbayDay,
  type AdmissionDetailDto,
} from "@school-kit/types";

import { AdmissionActions } from "@/components/admissions/admission-actions";
import { DetailSlideover } from "@/components/shared/detail-slideover";
import { InlineAlert } from "@/components/shared/inline-alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  admissionDocumentUrl,
  getAdmission,
} from "@/lib/admissions/admissions-api";
import { ApiError } from "@/lib/api-client";
import { useAuth } from "@/lib/auth/use-auth";
import {
  adjacentId,
  canOpenAdmissionDocuments,
  positionLabel,
} from "@/lib/slideover/detail-slideover";

const GENDER = { MALE: "Male", FEMALE: "Female", OTHER: "Other" } as const;
const RELATIONSHIP: Record<string, string> = {
  FATHER: "Father",
  MOTHER: "Mother",
  GUARDIAN: "Guardian",
  UNCLE: "Uncle",
  AUNT: "Aunt",
  GRANDPARENT: "Grandparent",
  SIBLING: "Sibling",
  OTHER: "Other",
};

export function AdmissionSlideover({
  applicationId,
  ids,
  basePath,
  onClose,
  onStep,
  onChanged,
}: {
  applicationId: string;
  /** Ids in the current status tab, for Prev/Next and position. */
  ids: readonly string[];
  basePath: string;
  onClose: () => void;
  onStep: (id: string) => void;
  /** Refresh the queue behind the panel after a decision. */
  onChanged: () => void;
}) {
  const [a, setA] = useState<AdmissionDetailDto | null>(null);
  const [error, setError] = useState<string | null>(null);
  // Stale-response guard, as in the student panel: only the latest
  // application may paint, and the previous one clears on step so its
  // Decision actions can never target the wrong child.
  const loadSeq = useRef(0);

  const load = useCallback(async () => {
    const seq = ++loadSeq.current;
    setError(null);
    try {
      const detail = await getAdmission(applicationId);
      if (loadSeq.current !== seq || detail.id !== applicationId) return;
      setA(detail);
    } catch (e) {
      if (loadSeq.current !== seq) return;
      setA(null);
      setError(
        e instanceof ApiError
          ? e.status === 404
            ? "This application could not be found."
            : e.message
          : "Could not load this application. Try again.",
      );
    }
  }, [applicationId]);

  useEffect(() => {
    setA(null);
    void load();
  }, [load]);

  const reload = useCallback(async () => {
    await load();
    onChanged();
  }, [load, onChanged]);

  const current = a && a.id === applicationId ? a : null;
  const prev = adjacentId(ids, applicationId, -1);
  const next = adjacentId(ids, applicationId, 1);

  return (
    <DetailSlideover
      wide
      label="Application detail"
      eyebrow="Admissions"
      title={current ? current.childName : "Application"}
      subtitle={
        current
          ? `${current.reference} · for ${current.classLevel} · applied ${formatSickbayDay(current.submittedAt)}`
          : "Loading…"
      }
      status={
        current ? (
          <Badge
            variant={
              current.status === "SUBMITTED"
                ? "warning"
                : current.status === "ADMITTED" ||
                    current.status === "OFFER_ACCEPTED"
                  ? "success"
                  : "muted"
            }
          >
            {ADMISSION_STATUS_LABEL[current.status]}
          </Badge>
        ) : null
      }
      position={positionLabel(ids, applicationId)}
      onPrev={prev ? () => onStep(prev) : null}
      onNext={next ? () => onStep(next) : null}
      prevLabel="Previous application"
      nextLabel="Next application"
      onClose={onClose}
      footer={
        <Button asChild variant="outline" className="w-full">
          <Link href={`${basePath}/${applicationId}`}>Open full page</Link>
        </Button>
      }
    >
      {error ? (
        <div className="space-y-3">
          <InlineAlert tone="destructive">{error}</InlineAlert>
          <Button type="button" variant="outline" onClick={() => void load()}>
            Try again
          </Button>
        </div>
      ) : !current ? (
        <p className="flex items-center gap-2 text-sm text-muted-foreground">
          <Loader2 className="h-4 w-4 animate-spin" /> Loading application…
        </p>
      ) : (
        <div className="space-y-4 text-sm">
          {/* Same component as the full page: review/assessment/result for
              admission.review (deputies included), offer/reject/withdraw/
              acceptance for admission.manage, Admit for admission.admit.
              Buttons follow the permissions the API enforces. */}
          <AdmissionActions a={current} onChanged={reload} />

          <section
            aria-label="The child"
            className="space-y-2 rounded-md border bg-card p-4"
          >
            <h3 className="font-medium">The child</h3>
            <dl className="grid gap-2 sm:grid-cols-2">
              <Fact
                label="Name"
                value={`${current.childFirstName} ${current.childLastName}`}
              />
              <Fact
                label="Date of birth"
                value={formatSickbayDay(`${current.dateOfBirth}T12:00:00Z`)}
              />
              <Fact label="Gender" value={GENDER[current.gender]} />
              <Fact label="Class applied for" value={current.classLevel} />
            </dl>
          </section>

          <section
            aria-label="Parent or guardian"
            className="space-y-2 rounded-md border bg-card p-4"
          >
            <h3 className="font-medium">Parent or guardian</h3>
            <dl className="grid gap-2 sm:grid-cols-2">
              <Fact
                label="Name"
                value={`${current.guardian.firstName} ${current.guardian.lastName}`}
              />
              <Fact
                label="Relationship"
                value={
                  RELATIONSHIP[current.guardian.relationship] ??
                  current.guardian.relationship
                }
              />
              <Fact
                label="Phone"
                value={
                  <a
                    href={`tel:${current.guardian.phone}`}
                    className="text-primary hover:underline"
                  >
                    {current.guardian.phone}
                  </a>
                }
              />
              <Fact
                label="Email"
                value={
                  <a
                    href={`mailto:${current.guardian.email}`}
                    className="break-all text-primary hover:underline"
                  >
                    {current.guardian.email}
                  </a>
                }
              />
            </dl>
            {current.secondGuardian ? (
              <p className="break-words">
                Also: {current.secondGuardian.name} (
                {RELATIONSHIP[current.secondGuardian.relationship] ??
                  current.secondGuardian.relationship}
                ) · {current.secondGuardian.phone}
                {current.secondGuardian.email
                  ? ` · ${current.secondGuardian.email}`
                  : ""}
              </p>
            ) : null}
          </section>

          {current.details.length > 0 ? (
            <section
              aria-label="More about the child"
              className="space-y-2 rounded-md border bg-card p-4"
            >
              <h3 className="font-medium">More about the child</h3>
              <dl className="space-y-2">
                {current.details.map((d) => (
                  <Fact key={d.label} label={d.label} value={d.value} />
                ))}
              </dl>
            </section>
          ) : null}

          <AdmissionDocumentsChecklist a={current} />
        </div>
      )}
    </DetailSlideover>
  );
}

/**
 * Documents checklist with % complete, shared by the slideover and the
 * full application page. Every reviewer sees what was asked for, what
 * arrived and what is missing; only owner/admin/Admissions officer get an
 * Open button (the API re-checks before signing a link).
 */
export function AdmissionDocumentsChecklist({
  a,
}: {
  a: AdmissionDetailDto;
}) {
  const { roles } = useAuth();
  const canOpen = canOpenAdmissionDocuments(roles.map((r) => r.key));
  const [error, setError] = useState<string | null>(null);
  const percent = a.documentsCompletePercent;
  const missingRequired = a.documentsChecklist.filter(
    (item) => item.required && !item.received,
  );

  async function open(documentId: string) {
    setError(null);
    try {
      const { url } = await admissionDocumentUrl(a.id, documentId);
      window.open(url, "_blank", "noopener");
    } catch (e) {
      setError(
        e instanceof ApiError ? e.message : "Could not open the document.",
      );
    }
  }

  return (
    <section
      aria-label="Documents"
      className="space-y-3 rounded-md border bg-card p-4 text-sm"
    >
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h3 className="font-medium">Documents</h3>
        {percent !== null ? (
          <p className="text-muted-foreground">
            <span className="font-semibold text-foreground">{percent}%</span>{" "}
            of required documents received
          </p>
        ) : (
          <p className="text-muted-foreground">
            No documents are required for this application
          </p>
        )}
      </div>
      {percent !== null ? (
        <div
          className="h-2 overflow-hidden rounded-full bg-muted"
          role="progressbar"
          aria-valuenow={percent}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-label="Required documents received"
        >
          <div
            className="h-full rounded-full bg-primary"
            style={{ width: `${percent}%` }}
          />
        </div>
      ) : null}
      {missingRequired.length > 0 ? (
        <p className="text-muted-foreground">
          Still missing:{" "}
          {missingRequired.map((item) => item.label).join(", ")}.
        </p>
      ) : null}
      {error ? <InlineAlert tone="destructive">{error}</InlineAlert> : null}
      {a.documentsChecklist.length === 0 ? (
        <p className="text-muted-foreground">No documents were asked for.</p>
      ) : (
        <ul className="space-y-2">
          {a.documentsChecklist.map((item) => {
            const file = a.documentFiles.find((d) => d.id === item.documentId);
            return (
              <li
                key={item.slot}
                className="flex flex-wrap items-center justify-between gap-2"
              >
                <span className="flex min-w-0 items-center gap-2">
                  {item.received ? (
                    <Check
                      className="h-4 w-4 shrink-0 text-emerald-600"
                      aria-hidden
                    />
                  ) : (
                    <X
                      className="h-4 w-4 shrink-0 text-muted-foreground"
                      aria-hidden
                    />
                  )}
                  <span className="break-words">
                    {item.label}
                    <span className="text-muted-foreground">
                      {" "}
                      · {item.required ? "Required" : "Optional"} ·{" "}
                      {item.received ? "Received" : "Not sent"}
                      {file
                        ? ` (${file.ext.toUpperCase()}, ${Math.max(1, Math.round(file.sizeBytes / 1024))} KB)`
                        : ""}
                    </span>
                  </span>
                </span>
                {item.documentId ? (
                  canOpen ? (
                    <Button
                      size="sm"
                      variant="outline"
                      onClick={() => void open(item.documentId!)}
                      aria-label={`Open ${item.label}`}
                    >
                      Open
                    </Button>
                  ) : (
                    <span className="text-xs text-muted-foreground">
                      Only an admin or the Admissions officer can open this
                    </span>
                  )
                ) : null}
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}

function Fact({
  label,
  value,
}: {
  label: string;
  value: React.ReactNode;
}) {
  return (
    <div className="min-w-0">
      <dt className="text-xs uppercase tracking-wide text-muted-foreground">
        {label}
      </dt>
      <dd className="break-words">{value}</dd>
    </div>
  );
}
