"use client";

import Link from "next/link";
import { Suspense, useCallback, useEffect, useState } from "react";

import {
  ADMISSION_STATUS_LABEL,
  admissionStatusValues,
  formatSickbayDay,
  type AdmissionListDto,
  type AdmissionListItemDto,
  type AdmissionStatus,
} from "@school-kit/types";

import { AdmissionSlideover } from "@/components/admissions/admission-slideover";
import { useSlideoverParam } from "@/components/shared/detail-slideover";
import { InlineAlert } from "@/components/shared/inline-alert";
import { ListExportMenu } from "@/components/shared/list-export-menu";
import { Button } from "@/components/ui/button";
import { listAdmissions } from "@/lib/admissions/admissions-api";
import { ApiError } from "@/lib/api-client";
import type { CsvColumn } from "@/lib/csv-export";

// Phase 9 / CP7.1 — the school's applicants (docs/modules/phase-9.md §16.8),
// listed apart from students until the school admits them. One tab per
// status, with its count; "New" first, oldest first, so nothing waits long.

const GENDER = { MALE: "Boy", FEMALE: "Girl", OTHER: "Other" } as const;

const COLUMNS: CsvColumn<AdmissionListItemDto>[] = [
  { header: "Reference", accessor: (a) => a.reference },
  { header: "Child", accessor: (a) => a.childName },
  { header: "Gender", accessor: (a) => GENDER[a.gender] },
  { header: "Date of birth", accessor: (a) => a.dateOfBirth },
  { header: "Class applied for", accessor: (a) => a.classLevel },
  { header: "Parent or guardian", accessor: (a) => a.guardianName },
  { header: "Phone", accessor: (a) => a.guardianPhone },
  { header: "Applied on", accessor: (a) => formatSickbayDay(a.submittedAt) },
  { header: "Documents", accessor: (a) => a.documents },
];

export function AdmissionsList({ basePath }: { basePath: string }) {
  // useSearchParams (the ?application= slideover deep link) needs a
  // Suspense boundary on both the admin and teacher admissions pages.
  return (
    <Suspense fallback={null}>
      <AdmissionsListInner basePath={basePath} />
    </Suspense>
  );
}

function AdmissionsListInner({ basePath }: { basePath: string }) {
  const [status, setStatus] = useState<AdmissionStatus>("SUBMITTED");
  const [data, setData] = useState<AdmissionListDto | null>(null);
  const [error, setError] = useState<string | null>(null);
  // Row click opens the application slideover over this queue
  // (?application=<id>): the status tab and scroll stay put, Back closes
  // the panel, Prev/Next steps within this tab's applications.
  const slideover = useSlideoverParam("application");

  const load = useCallback(() => {
    listAdmissions(status)
      .then(setData)
      .catch((e: unknown) =>
        setError(
          e instanceof ApiError
            ? e.message
            : "Could not load the applications.",
        ),
      );
  }, [status]);

  useEffect(() => {
    setData(null);
    load();
  }, [load]);

  return (
    <div className="space-y-4">
      <div
        className="flex flex-wrap gap-2"
        role="group"
        aria-label="Applications by status"
      >
        {admissionStatusValues.map((s) => (
          <Button
            key={s}
            size="sm"
            variant={status === s ? "default" : "outline"}
            aria-pressed={status === s}
            onClick={() => setStatus(s)}
          >
            {ADMISSION_STATUS_LABEL[s]}
            {data ? ` (${data.counts[s]})` : ""}
          </Button>
        ))}
      </div>
      {data && data.items.length > 0 && (
        <ListExportMenu
          title={`Admission applications — ${ADMISSION_STATUS_LABEL[status]}`}
          csvFilename={`admission-applications-${status.toLowerCase()}.csv`}
          columns={COLUMNS}
          getRows={() => data.items}
        />
      )}
      {error && <InlineAlert>{error}</InlineAlert>}
      {!data ? (
        <p className="text-sm text-muted-foreground">Loading…</p>
      ) : data.items.length === 0 ? (
        <p className="text-sm text-muted-foreground">No applications here.</p>
      ) : (
        <ul className="divide-y rounded-md border bg-card">
          {data.items.map((a) => (
            <li key={a.id}>
              <Link
                href={`${basePath}?application=${a.id}`}
                aria-current={slideover.selectedId === a.id ? "true" : undefined}
                onClick={(event) => {
                  if (
                    !event.metaKey &&
                    !event.ctrlKey &&
                    !event.shiftKey &&
                    !event.altKey &&
                    event.button === 0
                  ) {
                    event.preventDefault();
                    slideover.open(a.id);
                  }
                }}
                className={`flex flex-wrap items-start justify-between gap-2 p-3 text-sm hover:bg-muted/40 ${slideover.selectedId === a.id ? "bg-muted/60" : ""}`}
              >
                <div className="min-w-0">
                  <p className="break-words font-medium">{a.childName}</p>
                  <p className="text-muted-foreground">
                    {a.classLevel} · {GENDER[a.gender]} · born{" "}
                    {formatSickbayDay(`${a.dateOfBirth}T12:00:00Z`)}
                  </p>
                  <p className="break-words text-muted-foreground">
                    {a.guardianName} · {a.guardianPhone}
                  </p>
                </div>
                <div className="text-right text-xs text-muted-foreground">
                  <p>{a.reference}</p>
                  <p>{formatSickbayDay(a.submittedAt)}</p>
                  <p>
                    {a.documents === 1
                      ? "1 document"
                      : `${a.documents} documents`}
                  </p>
                </div>
              </Link>
            </li>
          ))}
        </ul>
      )}
      {slideover.selectedId ? (
        <AdmissionSlideover
          key={slideover.selectedId}
          applicationId={slideover.selectedId}
          ids={(data?.items ?? []).map((item) => item.id)}
          basePath={basePath}
          onClose={slideover.close}
          onStep={slideover.step}
          onChanged={load}
        />
      ) : null}
    </div>
  );
}
