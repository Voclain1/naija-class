"use client";

import { ArrowLeft, Download, Loader2, RefreshCw } from "lucide-react";
import Link from "next/link";
import { useParams } from "next/navigation";
import { useCallback, useEffect, useMemo, useState } from "react";
import { toast } from "sonner";

import type { ReportCardDetailDto } from "@school-kit/types";

import { Appear, EmptyState, PageHeader, PageSkeleton } from "@/components/layout/page-primitives";
import { PdfStatusBadge, WorkflowStatusBadge } from "@/components/report-cards/status-badges";
import { ReportProfileEditor } from "@/components/report-cards/report-profile-editor";
import { StatCard } from "@/components/shared/stat-card";
import { Button } from "@/components/ui/button";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { ApiError } from "@/lib/api-client";
import { useAuth } from "@/lib/auth/use-auth";
import {
  getReportCardById,
  getReportCardPdfUrl,
  renderReportCards,
  updateFormTeacherComment,
  updatePrincipalNote,
} from "@/lib/report-cards/report-card-api";
import { formatAverage, formatInt, formatOrdinal, fullStudentName } from "@/lib/report-cards/format";
import { reportCardRoleFlags } from "@/lib/report-cards/report-card-roles";
import { openInNewTab } from "@/lib/report-cards/open-in-new-tab";

type Status =
  | { kind: "loading" }
  | { kind: "error"; message: string }
  | { kind: "not-found" }
  | { kind: "ready"; data: ReportCardDetailDto };

const POLL_MS = 4000;

// Single report-card detail/edit page, shared between the admin route
// (/report-cards/[armId]/[reportCardId]) and the teacher route (/teacher/
// report-cards/[armId]/[reportCardId] — a form teacher's own card only).
// `basePath` is the board root, for the "Back to board" link.
export function ReportCardDetailPage({ basePath }: { basePath: string }) {
  const params = useParams<{ armId: string; reportCardId: string }>();
  const { armId, reportCardId } = params;
  const { roles } = useAuth();
  const flags = useMemo(() => reportCardRoleFlags(roles.map((r) => r.key)), [roles]);
  const canManage = flags.canManage;

  const [status, setStatus] = useState<Status>({ kind: "loading" });

  const load = useCallback(
    async (silent = false) => {
      if (!silent) setStatus({ kind: "loading" });
      try {
        const data = await getReportCardById(reportCardId);
        setStatus({ kind: "ready", data });
      } catch (e) {
        if (e instanceof ApiError && e.status === 404) {
          setStatus({ kind: "not-found" });
          return;
        }
        setStatus({
          kind: "error",
          message: e instanceof ApiError ? e.message : "Could not load the report card.",
        });
      }
    },
    [reportCardId],
  );

  useEffect(() => {
    void load();
  }, [load]);

  // Poll while a render is active: GENERATING, or RELEASED+PENDING (just-released,
  // awaiting the worker) so the badge + download action update.
  const card = status.kind === "ready" ? status.data.reportCard : null;
  const shouldPoll = card
    ? card.pdfStatus === "GENERATING" || (card.pdfStatus === "PENDING" && card.status === "RELEASED")
    : false;
  useEffect(() => {
    if (!shouldPoll) return;
    const id = setInterval(() => void load(true), POLL_MS);
    return () => clearInterval(id);
  }, [shouldPoll, load]);

  const onDownload = useCallback(async () => {
    try {
      const { signedUrl } = await getReportCardPdfUrl(reportCardId);
      // Anchor-click, NOT window.open(): the await above broke the synchronous
      // user-gesture chain, so window.open() gets silently popup-blocked.
      openInNewTab(signedUrl);
    } catch (e) {
      toast.error(e instanceof ApiError ? e.message : "Couldn't get download link — try again.");
    }
  }, [reportCardId]);

  const onRegenerate = useCallback(async () => {
    if (status.kind !== "ready") return;
    const { termId, classArmId } = status.data.reportCard;
    try {
      await renderReportCards(termId, classArmId, reportCardId);
      toast.success("Regenerating PDF…");
      setStatus((prev) =>
        prev.kind === "ready"
          ? { ...prev, data: { ...prev.data, reportCard: { ...prev.data.reportCard, pdfStatus: "GENERATING" } } }
          : prev,
      );
    } catch (e) {
      toast.error(e instanceof ApiError ? e.message : "Could not regenerate the PDF.");
    }
  }, [status, reportCardId]);

  const onSaveFormComment = useCallback(
    async (value: string | null) => {
      try {
        await updateFormTeacherComment(reportCardId, value);
        toast.success("Comment saved.");
        await load(true);
      } catch (e) {
        toast.error(e instanceof ApiError ? e.message : "Could not save the comment.");
      }
    },
    [reportCardId, load],
  );

  const onSavePrincipalNote = useCallback(
    async (value: string | null) => {
      if (status.kind !== "ready") return;
      const { termId, classArmId } = status.data.reportCard;
      try {
        await updatePrincipalNote(termId, classArmId, value);
        toast.success("Principal's note saved — it applies to every card in this arm.");
        await load(true);
      } catch (e) {
        toast.error(e instanceof ApiError ? e.message : "Could not save the principal's note.");
      }
    },
    [status, load],
  );

  // Component columns (CA1/CA2/Exam…) from the first subject — consistent across
  // subjects, mirroring how the PDF template derives its header.
  const componentLabels = useMemo(() => {
    if (status.kind !== "ready") return [];
    return status.data.subjects[0]?.components.map((c) => c.label) ?? [];
  }, [status]);

  return (
    <div className="mx-auto flex w-full max-w-5xl flex-col gap-6">
      <Link
        href={`${basePath}/${armId}`}
        className="inline-flex w-fit items-center gap-1 text-sm text-muted-foreground hover:text-foreground"
      >
        <ArrowLeft className="h-4 w-4" />
        Back to board
      </Link>

      {status.kind === "loading" ? (
        <PageSkeleton rows={6} />
      ) : status.kind === "error" ? (
        <div className="rounded-md border border-destructive/40 bg-destructive/5 p-4 text-sm text-destructive">
          {status.message}
        </div>
      ) : status.kind === "not-found" ? (
        <EmptyState
          title="Report card not found."
          body="It may have been removed, or it isn't one of your classes."
          action={
            <Button asChild variant="outline">
              <Link href={`${basePath}/${armId}`}>Back to the board</Link>
            </Button>
          }
        />
      ) : (
        <Appear className="flex flex-col gap-6">
          <ReportCardDetail
            data={status.data}
            componentLabels={componentLabels}
            canManage={canManage}
            canPrincipalOnly={flags.canPrincipalOnly}
            canEditFormComment={canManage || roles.some((r) => r.key === "teacher")}
            onDownload={onDownload}
            onRegenerate={onRegenerate}
            onSaveFormComment={onSaveFormComment}
            onSavePrincipalNote={onSavePrincipalNote}
            onReload={() => void load(true)}
          />
        </Appear>
      )}
    </div>
  );
}

function ReportCardDetail({
  data,
  componentLabels,
  canManage,
  canPrincipalOnly,
  canEditFormComment,
  onDownload,
  onRegenerate,
  onSaveFormComment,
  onSavePrincipalNote,
  onReload,
}: {
  onReload: () => void;
  data: ReportCardDetailDto;
  componentLabels: string[];
  canManage: boolean;
  canPrincipalOnly: boolean;
  canEditFormComment: boolean;
  onDownload: () => void;
  onRegenerate: () => void;
  onSaveFormComment: (value: string | null) => Promise<void>;
  onSavePrincipalNote: (value: string | null) => Promise<void>;
}) {
  const { reportCard, student, subjects } = data;
  // Form comment: owner/admin or the arm's form teacher (API role gate
  // owner/admin/teacher + form-teacher guard), DRAFT/SUBJECT_REVIEWED only.
  // Oversight/HOD/Exam readers see it read-only — never a Save that 403s.
  // Principal note: owner/admin/Principal/Head only (deputies gated out),
  // FORM_REVIEWED only.
  const formEditable = canEditFormComment && (reportCard.status === "DRAFT" || reportCard.status === "SUBJECT_REVIEWED");
  const principalEditable = canPrincipalOnly && reportCard.status === "FORM_REVIEWED";

  return (
    <>
      {/* One card, one student: the two status badges belong beside the
          actions rather than opposite the name, because "where is this card in
          the workflow" and "what can I do about it" are the same question. */}
      <PageHeader
        title={fullStudentName(student)}
        subtitle={student.admissionNumber}
        actions={
          <>
            <WorkflowStatusBadge status={reportCard.status} />
            <PdfStatusBadge status={reportCard.pdfStatus} />
            {reportCard.pdfStatus === "GENERATED" && (
              <Button
                type="button"
                variant="outline"
                onClick={onDownload}
                className="text-emerald-700 hover:bg-emerald-50 hover:text-emerald-700"
              >
                <Download className="h-4 w-4" />
                Download PDF
              </Button>
            )}
            {canManage && (reportCard.pdfStatus === "GENERATED" || reportCard.pdfStatus === "FAILED") && (
              <Button type="button" variant="outline" onClick={onRegenerate}>
                <RefreshCw className="h-4 w-4" />
                Regenerate
              </Button>
            )}
          </>
        }
      />

      {subjects.length === 0 ? (
        <EmptyState
          title="No scores entered for this student."
          body="The card has no content yet — enter and sign off scores in the gradebook first."
        />
      ) : (
        <>
          {/* Per-subject breakdown */}
          <div className="overflow-hidden rounded-md border">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Subject</TableHead>
                  {componentLabels.map((label) => (
                    <TableHead key={label} className="text-center">
                      {label}
                    </TableHead>
                  ))}
                  <TableHead className="text-center">Total</TableHead>
                  <TableHead className="text-center">Grade</TableHead>
                  <TableHead className="text-center">Position</TableHead>
                  <TableHead>Comment</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {subjects.map((subject) => (
                  <TableRow key={subject.subjectId}>
                    <TableCell className="font-medium">{subject.subjectName}</TableCell>
                    {subject.components.map((c) => (
                      <TableCell key={c.componentId} className="text-center tabular-nums">
                        {formatInt(c.score)}
                      </TableCell>
                    ))}
                    <TableCell className="text-center font-semibold tabular-nums">{subject.totalScore}</TableCell>
                    <TableCell className="text-center">{subject.letterGrade ?? "—"}</TableCell>
                    <TableCell className="text-center tabular-nums">{formatOrdinal(subject.subjectPosition)}</TableCell>
                    <TableCell className="text-muted-foreground">{subject.subjectComment ?? "—"}</TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>

          <p className="text-xs text-muted-foreground">
            Grades above are the same grades saved in the gradebook, worked out
            with your school&rsquo;s grading scale. The scale is shown on the
            gradebook score-entry screen and printed on the report card.
          </p>

          {/* Rollup */}
          <section className="grid grid-cols-2 gap-3 sm:grid-cols-4">
            <StatCard label="Subjects" value={formatInt(reportCard.subjectsCount)} />
            <StatCard label="Total score" value={formatInt(reportCard.overallTotal)} />
            <StatCard label="Average" value={formatAverage(reportCard.overallAverage)} />
            <StatCard label="Position in class" value={formatOrdinal(reportCard.overallPosition)} />
            {/* Phase 8c / CP5a — the year so far, final term only. */}
            {reportCard.cumulativeAverage !== null ? (
              <StatCard
                label={`Year average (${reportCard.cumulativeTerms ?? 0} term${reportCard.cumulativeTerms === 1 ? "" : "s"})`}
                value={formatAverage(reportCard.cumulativeAverage)}
              />
            ) : null}
            {reportCard.cumulativePosition !== null ? (
              <StatCard label="Year position" value={formatOrdinal(reportCard.cumulativePosition)} />
            ) : null}
          </section>
        </>
      )}

      <ReportProfileEditor card={reportCard} definitions={data.customFieldDefinitions ?? []} editable={formEditable} onSaved={onReload} />

      {/* Comments — editable in the state windows the workflow allows (slice 6). */}
      <section className="flex flex-col gap-4">
        <EditableComment
          title="Form teacher's comment"
          body={reportCard.formTeacherComment}
          editable={formEditable}
          placeholder="Write a comment about this student's term…"
          onSave={onSaveFormComment}
        />
        <EditableComment
          title="Principal's remark"
          body={reportCard.principalNote}
          editable={principalEditable}
          placeholder="Write the principal's remark for this arm…"
          explanation="This note appears on all report cards in this arm. Editing here updates all cards."
          onSave={onSavePrincipalNote}
        />
      </section>
    </>
  );
}

// A comment field that is an editable textarea (with a change-gated Save) in the
// allowed states, and a read-only display otherwise. Save is disabled until the
// content differs from the server value (no no-op writes). Empty → null (clear).
function EditableComment({
  title,
  body,
  editable,
  placeholder,
  explanation,
  onSave,
}: {
  title: string;
  body: string | null;
  editable: boolean;
  placeholder: string;
  explanation?: string;
  onSave: (value: string | null) => Promise<void>;
}) {
  const [draft, setDraft] = useState(body ?? "");
  const [saving, setSaving] = useState(false);
  useEffect(() => {
    setDraft(body ?? "");
  }, [body]);

  if (!editable) return <CommentBlock title={title} body={body} />;

  const normalized = draft.trim() === "" ? null : draft;
  const changed = normalized !== (body ?? null);
  const save = async () => {
    if (!changed || saving) return;
    setSaving(true);
    try {
      await onSave(normalized);
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="flex flex-col gap-1.5">
      <div className="text-xs font-semibold uppercase text-muted-foreground">{title}</div>
      {explanation && <p className="text-xs text-muted-foreground">{explanation}</p>}
      <textarea
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        rows={3}
        placeholder={placeholder}
        className="w-full rounded-md border bg-background px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-ring"
      />
      <div className="flex justify-end">
        <Button type="button" size="sm" onClick={() => void save()} disabled={!changed || saving}>
          {saving ? <Loader2 className="h-4 w-4 animate-spin" /> : null}
          Save
        </Button>
      </div>
    </div>
  );
}

function CommentBlock({ title, body }: { title: string; body: string | null }) {
  return (
    <div className="flex flex-col gap-1.5">
      <div className="text-xs font-semibold uppercase text-muted-foreground">{title}</div>
      <div className="min-h-[2.5rem] whitespace-pre-wrap rounded-md border bg-muted/10 px-3 py-2 text-sm">
        {body ? body : <span className="italic text-muted-foreground">Not yet written</span>}
      </div>
    </div>
  );
}
