"use client";

import { ArrowLeft, CheckCircle2, Download, FileText, Loader2, RefreshCw, RotateCcw, Send, TriangleAlert } from "lucide-react";
import Link from "next/link";
import { useParams, useSearchParams } from "next/navigation";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";

import {
  PROMOTION_STATUS_LABELS,
  type PromotionStatusDto,
  type ReportCardBoardResponse,
  type ReportCardBoardRowDto,
  type ReportCardStatusDto,
  type ResultAccessModeDto,
} from "@school-kit/types";

import { EmptyState, PageHeader } from "@/components/layout/page-primitives";
import { FormComments } from "@/components/report-cards/form-comments";
import { ReleaseReportCardsDialog } from "@/components/report-cards/release-report-cards-dialog";
import { PdfStatusBadge, WorkflowStatusBadge } from "@/components/report-cards/status-badges";
import { ReportCardRoster } from "@/components/report-cards/report-card-roster";
import { ReopenModal } from "@/components/report-cards/reopen-modal";
import { WorkflowGuidance } from "@/components/report-cards/workflow-guidance";
import { ArmHiddenSubjects } from "@/components/subjects/arm-hidden-subjects";
import { Button } from "@/components/ui/button";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { listAcademicYears, listTerms } from "@/lib/academic-years/academic-years-api";
import { ApiError } from "@/lib/api-client";
import { useAuth } from "@/lib/auth/use-auth";
import { listClassArms } from "@/lib/class-arms/class-arms-api";
import {
  approveArm,
  buildReportCards,
  formReviewArm,
  getReportCardBoard,
  getReportCardPdfUrl,
  releaseArm,
  renderReportCards,
  reopenArm,
  updatePromotionStatus,
} from "@/lib/report-cards/report-card-api";
import { formatAverage, formatInt, formatOrdinal, formatStamp, fullStudentName } from "@/lib/report-cards/format";
import { openInNewTab } from "@/lib/report-cards/open-in-new-tab";
import { getMyScope } from "@/lib/teacher/teacher-scope-api";
import { getSchoolMe } from "@/lib/onboarding/schools-api";

type Status =
  | { kind: "loading" }
  | { kind: "error"; message: string }
  | { kind: "out-of-scope" }
  | { kind: "no-term" }
  | { kind: "ready"; armName: string; classLevelId: string | null; termId: string; termName: string };

const POLL_MS = 4000;

const PROMOTION_OPTIONS = Object.entries(PROMOTION_STATUS_LABELS) as [PromotionStatusDto, string][];

// The workflow board for one class arm's report cards, shared between the
// admin route (/report-cards/[armId]) and the teacher route (/teacher/
// report-cards/[armId] — a form teacher's own arm only). `basePath` is the
// picker/board root so "All classes" and per-row "View" links stay correct
// under either route group.
export function ReportCardBoard({ basePath }: { basePath: string }) {
  const params = useParams<{ armId: string }>();
  const armId = params.armId;
  const search = useSearchParams();
  const queryTermId = search.get("termId");
  const { roles } = useAuth();
  const canManage = useMemo(() => roles.some((r) => r.key === "owner" || r.key === "admin"), [roles]);
  const isOwner = useMemo(() => roles.some((r) => r.key === "owner"), [roles]);

  const [status, setStatus] = useState<Status>({ kind: "loading" });
  const [rows, setRows] = useState<ReportCardBoardRowDto[]>([]);
  const [roster, setRoster] = useState<ReportCardBoardResponse["roster"] | null>(null);
  const [signOffProgress, setSignOffProgress] = useState<ReportCardBoardResponse["signOffProgress"]>();
  const [building, setBuilding] = useState(false);
  const [rendering, setRendering] = useState(false);
  const [workflowBusy, setWorkflowBusy] = useState(false);
  const [reopenOpen, setReopenOpen] = useState(false);
  const [releaseOpen, setReleaseOpen] = useState(false);
  // Phase 8 / CP6a — the final term of the year takes a promotion status per
  // student, and its approval waits for all of them (D53).
  const [isFinalTerm, setIsFinalTerm] = useState(false);
  const [savingPromotion, setSavingPromotion] = useState<string | null>(null);
  const [workflowMode, setWorkflowMode] = useState<"SIMPLE" | "CONTROLLED">("CONTROLLED");

  // Resolve the arm name + term (manager: arms/terms APIs; form teacher: scope),
  // then load the board feed.
  const load = useCallback(async () => {
    setStatus({ kind: "loading" });
    try {
      let armName: string | null = null;
      let classLevelId: string | null = null;
      let termId = queryTermId;
      let termName = "";

      if (canManage) {
        const school = await getSchoolMe();
        setWorkflowMode(school.resultWorkflowMode);
        const arms = await listClassArms();
        const arm = arms.find((a) => a.id === armId);
        armName = arm?.name ?? null;
        classLevelId = arm?.classLevelId ?? null;
        if (!termId || !termName) {
          const years = await listAcademicYears();
          const currentYear = years.find((y) => y.isCurrent) ?? years[0] ?? null;
          const terms = currentYear ? await listTerms(currentYear.id) : [];
          const term = (termId ? terms.find((t) => t.id === termId) : null) ?? terms.find((t) => t.isCurrent) ?? terms[0] ?? null;
          termId = term?.id ?? null;
          termName = term?.name ?? "";
        }
      } else {
        const scope = await getMyScope();
        // Flag-B gate: a form teacher may only open arms they form-teach.
        if (!scope.formTeacherArmIds.includes(armId)) {
          setStatus({ kind: "out-of-scope" });
          return;
        }
        const arm = scope.classArms.find((a) => a.id === armId);
        armName = arm?.name ?? null;
        classLevelId = arm?.classLevelId ?? null;
        termId = scope.currentTerm?.id ?? null;
        termName = scope.currentTerm?.name ?? "";
      }

      if (armName === null) {
        setStatus({ kind: "out-of-scope" });
        return;
      }
      if (!termId) {
        setStatus({ kind: "no-term" });
        return;
      }

      const board = await getReportCardBoard(termId, armId);
      setRows(board.data);
      setRoster(board.roster ?? null);
      setSignOffProgress(board.signOffProgress);
      setIsFinalTerm(board.isFinalTerm);
      setStatus({ kind: "ready", armName, classLevelId, termId, termName });
    } catch (e) {
      if (e instanceof ApiError && e.status === 404) {
        setStatus({ kind: "out-of-scope" });
        return;
      }
      setStatus({
        kind: "error",
        message: e instanceof ApiError ? e.message : "Could not load the report-card board.",
      });
    }
  }, [armId, queryTermId, canManage]);

  useEffect(() => {
    void load();
  }, [load]);

  // Refresh just the board feed (used by polling + after actions), keeping the
  // resolved header context.
  const refreshRows = useCallback(
    async (termId: string) => {
      try {
        const board = await getReportCardBoard(termId, armId);
        setRows(board.data);
        setRoster(board.roster ?? null);
        setSignOffProgress(board.signOffProgress);
        setIsFinalTerm(board.isFinalTerm);
      } catch {
        // Transient; the next poll tick (or a manual reload) recovers.
      }
    },
    [armId],
  );

  // The arm's single workflow status (invariant: all cards share it). "MIXED" is
  // a defensive case that shouldn't occur by the batch-transition invariant.
  const armStatus = useMemo<ReportCardStatusDto | "MIXED" | null>(() => {
    if (rows.length === 0) return null;
    const set = new Set(rows.map((r) => r.reportCard.status));
    return set.size === 1 ? ([...set][0] as ReportCardStatusDto) : "MIXED";
  }, [rows]);

  // A release may also complete from another concurrent manager session. In
  // either case, close a stale confirmation as soon as the board reaches the
  // released state; no optimistic success message is shown before the API reply.
  useEffect(() => {
    if (releaseOpen && armStatus !== "PRINCIPAL_APPROVED") setReleaseOpen(false);
  }, [releaseOpen, armStatus]);

  // Cards with an active render: GENERATING, OR a RELEASED card still PENDING
  // (just-released, awaiting the worker → GENERATING → GENERATED). A PENDING card
  // in a non-RELEASED arm is un-rendered-by-design, not pending work.
  const ready = status.kind === "ready" ? status : null;
  const needsSignOff = armStatus === null || armStatus === "DRAFT" || armStatus === "SUBJECT_REVIEWED";
  useEffect(() => {
    if (!ready || !needsSignOff) return;
    const onFocus = () => void refreshRows(ready.termId);
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [ready, needsSignOff, refreshRows]);
  const renderingCount = rows.filter((r) => {
    const p = r.reportCard.pdfStatus;
    return p === "GENERATING" || (p === "PENDING" && r.reportCard.status === "RELEASED");
  }).length;
  const failedCount = rows.filter((r) => r.reportCard.pdfStatus === "FAILED").length;
  const promotionMissing = isFinalTerm ? rows.filter((r) => r.reportCard.promotionStatus === null).length : 0;
  const promotionEditable = isFinalTerm && canManage && armStatus === "FORM_REVIEWED";
  const missingAttendance = rows.filter((row) => row.reportCard.attendanceDaysOpened === null).length;
  // Drives the polling loop, the "Rendering…" banner, and the workflow-button
  // disable. True the instant release flips cards to GENERATING (optimistic).
  const shouldPoll = renderingCount > 0;
  const refreshRef = useRef(refreshRows);
  refreshRef.current = refreshRows;
  useEffect(() => {
    if (!ready || !shouldPoll) return;
    const id = setInterval(() => void refreshRef.current(ready.termId), POLL_MS);
    return () => clearInterval(id);
  }, [ready, shouldPoll]);

  const onBuild = useCallback(async () => {
    if (!ready) return;
    setBuilding(true);
    try {
      const result = await buildReportCards(ready.termId, armId);
      toast.success(`Built ${result.cardCount} report card${result.cardCount === 1 ? "" : "s"} for ${result.studentCount} student${result.studentCount === 1 ? "" : "s"}.`);
      await refreshRows(ready.termId);
    } catch (e) {
      toast.error(e instanceof ApiError ? e.message : "Could not build report cards.");
    } finally {
      setBuilding(false);
    }
  }, [ready, armId, refreshRows]);

  const onRenderAll = useCallback(async () => {
    if (!ready) return;
    setRendering(true);
    try {
      const result = await renderReportCards(ready.termId, armId);
      toast.success(`Generating ${result.enqueuedCount} PDF${result.enqueuedCount === 1 ? "" : "s"}…`);
      // Optimistically flip every card to GENERATING so polling starts.
      setRows((prev) => prev.map((r) => ({ ...r, reportCard: { ...r.reportCard, pdfStatus: "GENERATING" } })));
    } catch (e) {
      toast.error(e instanceof ApiError ? e.message : "Could not start PDF generation.");
    } finally {
      setRendering(false);
    }
  }, [ready, armId]);

  const onRegenerate = useCallback(
    async (reportCardId: string) => {
      if (!ready) return;
      try {
        await renderReportCards(ready.termId, armId, reportCardId);
        toast.success("Regenerating PDF…");
        setRows((prev) =>
          prev.map((r) =>
            r.reportCard.id === reportCardId
              ? { ...r, reportCard: { ...r.reportCard, pdfStatus: "GENERATING" } }
              : r,
          ),
        );
      } catch (e) {
        toast.error(e instanceof ApiError ? e.message : "Could not regenerate the PDF.");
      }
    },
    [ready, armId],
  );

  const onDownload = useCallback(async (reportCardId: string) => {
    try {
      const { signedUrl } = await getReportCardPdfUrl(reportCardId);
      // Anchor-click, NOT window.open(): the await above broke the synchronous
      // user-gesture chain, so window.open() gets silently popup-blocked. A
      // programmatic <a target=_blank>.click() inside the handler is treated as
      // direct user navigation by all major browsers.
      openInNewTab(signedUrl);
    } catch (e) {
      toast.error(e instanceof ApiError ? e.message : "Couldn't get download link — try again.");
    }
  }, []);

  // Run an arm-level workflow transition, then refresh the board. On release we
  // optimistically flip cards to RELEASED+GENERATING so the rendering banner +
  // spinners show immediately (polling reconciles against server truth).
  const runWorkflow = useCallback(
    async (action: () => Promise<void>, optimisticRelease = false) => {
      if (!ready) return;
      setWorkflowBusy(true);
      try {
        await action();
        if (optimisticRelease) {
          // GENERATING (not PENDING): the server briefly shows PENDING before the
          // worker picks up, but GENERATING gives immediate "working" feedback
          // (spinner + "Generating…" badge + the rendering banner); polling
          // reconciles within a tick. Mirrors Render-all's optimism.
          setRows((prev) => prev.map((r) => ({ ...r, reportCard: { ...r.reportCard, status: "RELEASED", pdfStatus: "GENERATING" } })));
        }
        await refreshRows(ready.termId);
      } catch (e) {
        toast.error(e instanceof ApiError ? e.message : "Action failed — try again.");
        await refreshRows(ready.termId);
      } finally {
        setWorkflowBusy(false);
      }
    },
    [ready, refreshRows],
  );

  const onFormReview = useCallback(() => {
    if (!ready) return;
    const termId = ready.termId;
    void runWorkflow(async () => {
      await formReviewArm(termId, armId);
      toast.success("Report cards sent for approval. Parents cannot see them yet.");
    });
  }, [ready, armId, runWorkflow]);

  const onApprove = useCallback(() => {
    if (!ready) return;
    const termId = ready.termId;
    void runWorkflow(async () => {
      await approveArm(termId, armId);
      toast.success("Report cards approved. Release them when you’re ready for families to view them.");
    });
  }, [ready, armId, runWorkflow]);

  const onPrepareForRelease = useCallback(() => {
    if (!ready) return;
    const termId = ready.termId;
    void runWorkflow(async () => {
      await formReviewArm(termId, armId);
      if (!isFinalTerm) {
        await approveArm(termId, armId);
        toast.success("Report cards checked and approved. Release them when you are ready.");
      } else {
        toast.success("Report cards checked. Set every promotion status, then approve them for release.");
      }
    });
  }, [ready, armId, isFinalTerm, runWorkflow]);

  // One student's promotion status. Updates the row in place from the server's
  // reply rather than refetching the whole board on every choice.
  const onPromotionChange = useCallback(async (reportCardId: string, value: PromotionStatusDto | null) => {
    setSavingPromotion(reportCardId);
    try {
      const updated = await updatePromotionStatus(reportCardId, value);
      setRows((prev) => prev.map((r) => (r.reportCard.id === reportCardId ? { ...r, reportCard: updated } : r)));
    } catch (e) {
      toast.error(e instanceof ApiError ? e.message : "Couldn't save the promotion status — try again.");
    } finally {
      setSavingPromotion(null);
    }
  }, []);

  const onRelease = useCallback(
    (accessMode: ResultAccessModeDto) => {
      if (!ready) return;
      const termId = ready.termId;
      return runWorkflow(async () => {
        const r = await releaseArm(termId, armId, accessMode);
        toast.success(
          `Released ${r.cardCount} report card${r.cardCount === 1 ? "" : "s"}${
            accessMode === "PIN" ? " behind result PINs" : ""
          } — generating PDFs…`,
        );
      }, true);
    },
    [ready, armId, runWorkflow],
  );

  // Reopen is its own handler (modal-driven, reason required). Kept open on error
  // so the user can retry (e.g. the ARM_RENDER_IN_FLIGHT race guard).
  const onReopen = useCallback(
    async (reason: string) => {
      if (!ready) return;
      try {
        await reopenArm(ready.termId, armId, reason);
        toast.success("Arm reopened to draft.");
        setReopenOpen(false);
        await refreshRows(ready.termId);
      } catch (e) {
        toast.error(e instanceof ApiError ? e.message : "Could not reopen — try again.");
      }
    },
    [ready, armId, refreshRows],
  );

  const lastBuilt = useMemo(() => {
    if (rows.length === 0) return null;
    return rows
      .map((r) => new Date(r.reportCard.createdAt).getTime())
      .reduce((a, b) => Math.max(a, b), 0);
  }, [rows]);

  return (
    <div className="mx-auto flex w-full max-w-7xl flex-col gap-6">
      <Link
        href={basePath}
        className="inline-flex w-fit items-center gap-1 text-sm text-muted-foreground hover:text-foreground"
      >
        <ArrowLeft className="h-4 w-4" />
        All classes
      </Link>

      {status.kind === "loading" ? (
        <BoardSkeleton />
      ) : status.kind === "error" ? (
        <div className="rounded-md border border-destructive/40 bg-destructive/5 p-4 text-sm text-destructive">
          {status.message}
        </div>
      ) : status.kind === "out-of-scope" ? (
        <EmptyState
          title="This isn't one of your classes."
          body="You can only open report cards for a class you are the form teacher of."
          action={
            <Button asChild variant="outline">
              <Link href={basePath}>Back to your classes</Link>
            </Button>
          }
        />
      ) : status.kind === "no-term" ? (
        <div className="rounded-md border border-amber-300/60 bg-amber-50 p-8 text-sm text-amber-800">
          <p className="font-medium">No active term.</p>
          <p className="mt-1">Ask an administrator to set the current term before building report cards.</p>
        </div>
      ) : (
        <>
          <PageHeader
            title={status.armName}
            subtitle={`${status.termName} · ${rows.length} report card${rows.length === 1 ? "" : "s"}${
              lastBuilt ? ` · last built ${formatStamp(new Date(lastBuilt))}` : ""
            }`}
            actions={
              <>
                {/* Form-review — DRAFT / SUBJECT_REVIEWED. owner/admin OR form
                    teacher (anyone who can open this board), gated server-side. */}
                {(armStatus === "DRAFT" || armStatus === "SUBJECT_REVIEWED") && (
                  <Button
                    type="button"
                    onClick={workflowMode === "SIMPLE" && canManage ? onPrepareForRelease : onFormReview}
                    disabled={workflowBusy || building || shouldPoll || signOffProgress?.ready === false}
                  >
                    {workflowBusy ? <Loader2 className="h-4 w-4 animate-spin" /> : <Send className="h-4 w-4" />}
                    {workflowMode === "SIMPLE" && canManage
                      ? isFinalTerm
                        ? "Check report cards"
                        : "Prepare for release"
                      : "Send for approval"}
                  </Button>
                )}

                {/* Approve — FORM_REVIEWED (owner/admin). */}
                {armStatus === "FORM_REVIEWED" && canManage && (
                  <Button
                    type="button"
                    onClick={onApprove}
                    disabled={workflowBusy || building || shouldPoll || promotionMissing > 0}
                    title={promotionMissing > 0 ? "Set a promotion status for every student first." : undefined}
                  >
                    {workflowBusy ? <Loader2 className="h-4 w-4 animate-spin" /> : <CheckCircle2 className="h-4 w-4" />}
                    Approve report cards
                  </Button>
                )}

                {/* Release — PRINCIPAL_APPROVED (owner/admin). */}
                {armStatus === "PRINCIPAL_APPROVED" && canManage && (
                  <Button type="button" onClick={() => setReleaseOpen(true)} disabled={workflowBusy || building || shouldPoll}>
                    {workflowBusy ? <Loader2 className="h-4 w-4 animate-spin" /> : <Send className="h-4 w-4" />}
                    Release results
                  </Button>
                )}

                {/* Render all PDFs — RELEASED, re-render existing artifacts (owner/admin). */}
                {armStatus === "RELEASED" && canManage && (
                  <Button type="button" variant="outline" onClick={onRenderAll} disabled={rendering || shouldPoll}>
                    {rendering ? <Loader2 className="h-4 w-4 animate-spin" /> : <RefreshCw className="h-4 w-4" />}
                    {rendering ? "Enqueueing…" : "Render all PDFs"}
                  </Button>
                )}

                {/* Reopen — OWNER only (admin excluded), from any finalised state. */}
                {isOwner &&
                  (armStatus === "SUBJECT_REVIEWED" ||
                    armStatus === "FORM_REVIEWED" ||
                    armStatus === "PRINCIPAL_APPROVED" ||
                    armStatus === "RELEASED") && (
                    <Button
                      type="button"
                      variant="outline"
                      onClick={() => setReopenOpen(true)}
                      disabled={workflowBusy || building || shouldPoll}
                      className="border-amber-300 text-amber-800 hover:bg-amber-50"
                    >
                      <RotateCcw className="h-4 w-4" />
                      Reopen arm
                    </Button>
                  )}
              </>
            }
          />

          <ReportCardRoster
            roster={roster}
            cardCount={rows.length}
            status={armStatus}
            canManage={canManage}
            isOwner={isOwner}
            busy={building || workflowBusy || shouldPoll}
            onBuild={() => void onBuild()}
          />

          {/* MIXED is a warning about the arm, not something to act on, so it
              reads as a banner under the title rather than as an item in a row
              of buttons — which is where it used to sit. */}
          {armStatus === "MIXED" && (
            <p className="inline-flex items-center gap-2 rounded-md border border-amber-300/60 bg-amber-50 px-3 py-2 text-sm text-amber-800">
              <TriangleAlert className="h-4 w-4" />
              Arm cards are in inconsistent states — contact administrator.
            </p>
          )}

          {/* Persistent render-progress feedback — survives fast batches that
              finish before the first poll tick, and slow 40-card batches. */}
          {armStatus && <WorkflowGuidance status={armStatus === "SUBJECT_REVIEWED" && signOffProgress?.ready === false ? "DRAFT" : armStatus} canManage={canManage} isOwner={isOwner} />}

          {needsSignOff && (
            <section aria-labelledby="sign-off-heading" className="space-y-3 rounded-md border bg-background p-4 text-sm">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h2 id="sign-off-heading" className="font-semibold">Subject sign-off</h2>
                <Button type="button" variant="outline" size="sm" onClick={() => void refreshRows(status.termId)}>
                  <RefreshCw className="h-4 w-4" /> Refresh progress
                </Button>
              </div>
              <p className="text-muted-foreground">Sign-off confirms that subject scores have been checked and saved. Open Gradebook, select the class and subject, save the required scores, then select “Sign off column”. No handwritten signature is needed.</p>
              {signOffProgress ? (
                <>
                  <p className="font-medium" role="status">
                    {signOffProgress.subjects.filter((subject) => subject.signedOff === subject.total).length} of {signOffProgress.subjects.length} subjects with entered scores signed off.
                    {signOffProgress.ready ? " Ready for report review." : " Sign-off is required before sending reports for approval."}
                  </p>
                  {signOffProgress.subjects.length === 0 && <p>No assessment records exist for this class and term yet.</p>}
                  {signOffProgress.subjects.some((subject) => subject.signedOff < subject.total) && (
                    <ul className="divide-y rounded-md border">
                      {signOffProgress.subjects.filter((subject) => subject.signedOff < subject.total).map((subject) => (
                        <li key={subject.subjectId} className="flex flex-wrap items-center justify-between gap-2 px-3 py-2">
                          <span className="min-w-0 break-words">{subject.subjectName} · {subject.signedOff} of {subject.total} records signed off</span>
                          {canManage ? <Link className="font-medium text-primary underline" href={`/gradebook/${armId}/${subject.subjectId}?termId=${encodeURIComponent(status.termId)}`}>Open gradebook</Link> : <span className="text-muted-foreground">Ask the assigned subject teacher or administrator</span>}
                        </li>
                      ))}
                    </ul>
                  )}
                </>
              ) : <p>Sign-off progress is unavailable. Check Gradebook or refresh this page.</p>}
              {!signOffProgress?.ready && <Link href={canManage ? "/gradebook" : "/teacher/gradebook"} className="inline-block font-medium text-primary underline">Go to Gradebook</Link>}
            </section>
          )}

          {/* Phase 8c / CP6b — how families reach a released class. Tinted and
              said in words, never an accent border (CLAUDE.md). */}
          {armStatus === "RELEASED" && rows[0]?.reportCard.accessMode === "PIN" ? (
            <p className="rounded-md bg-amber-50 px-3 py-2 text-sm text-amber-900">
              Released behind result PINs: families need a PIN card to open these results.{" "}
              {canManage ? (
                <Link href="/report-cards/pins" className="font-medium underline">
                  Manage result PINs
                </Link>
              ) : null}
            </p>
          ) : armStatus === "RELEASED" ? (
            <p className="rounded-md bg-emerald-50 px-3 py-2 text-sm text-emerald-900">
              Released free: families see these results in the parent portal and the app.
            </p>
          ) : null}

          {/* Phase 8 / CP6a — the end-of-year decision. A tinted notice that
              says the count in words; never an accent border (CLAUDE.md). */}
          {promotionEditable && rows.length > 0 ? (
            <p
              className={
                promotionMissing > 0
                  ? "rounded-md bg-amber-50 px-3 py-2 text-sm text-amber-800"
                  : "rounded-md bg-emerald-50 px-3 py-2 text-sm text-emerald-800"
              }
            >
              {promotionMissing > 0
                ? `This is the last term of the year. Set a promotion status for every student before approving — ${promotionMissing} still to set.`
                : "Every student has a promotion status. The arm can be approved."}
            </p>
          ) : null}

          {missingAttendance > 0 ? (
            <div className="flex items-start gap-2 rounded-md bg-amber-50 px-3 py-2 text-sm text-amber-900">
              <TriangleAlert className="mt-0.5 h-4 w-4 shrink-0" />
              <span>
                Attendance is missing for {missingAttendance} report card{missingAttendance === 1 ? "" : "s"}.
                This is missing data—not zero attendance. Complete the class register before release if attendance should appear on the cards.
              </span>
            </div>
          ) : null}

          {renderingCount > 0 ? (
            <div className="flex items-center gap-2 rounded-md border border-blue-200 bg-blue-50 px-3 py-2 text-sm text-blue-800">
              <Loader2 className="h-4 w-4 animate-spin motion-reduce:animate-none" />
              Rendering {renderingCount} report card{renderingCount === 1 ? "" : "s"}…
              {failedCount > 0 ? ` · ${failedCount} failed` : ""}
            </div>
          ) : failedCount > 0 && armStatus === "RELEASED" ? (
            <div className="flex items-center gap-2 rounded-md border border-destructive/40 bg-destructive/5 px-3 py-2 text-sm text-destructive">
              <TriangleAlert className="h-4 w-4" />
              {failedCount} report card{failedCount === 1 ? "" : "s"} failed to render — use Regenerate on the
              affected rows below.
            </div>
          ) : null}

          <ArmHiddenSubjects
            armId={armId}
            armName={status.armName}
            classLevelId={status.classLevelId}
            termId={status.termId}
            termName={status.termName}
          />

          {rows.length === 0 ? (
            <EmptyState
              title="No report cards yet."
              body={
                canManage
                  ? "Build them from the scores already entered for this class."
                  : "No report cards have been built for this class yet."
              }
              action={
                canManage ? (
                  <Button type="button" onClick={onBuild} disabled={building}>
                    {building ? (
                      <Loader2 className="h-4 w-4 animate-spin motion-reduce:animate-none" />
                    ) : (
                      <FileText className="h-4 w-4" />
                    )}
                    {building ? "Building…" : "Build report cards"}
                  </Button>
                ) : undefined
              }
            />
          ) : (
            <div className="overflow-hidden rounded-md border">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Student</TableHead>
                    <TableHead className="text-center">Subjects</TableHead>
                    <TableHead className="text-center">Total</TableHead>
                    <TableHead className="text-center">Average</TableHead>
                    <TableHead className="text-center">Position</TableHead>
                    <TableHead className="text-center">Attendance</TableHead>
                    {isFinalTerm ? <TableHead>Promotion</TableHead> : null}
                    <TableHead>Status</TableHead>
                    <TableHead>PDF</TableHead>
                    <TableHead className="text-right">Actions</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {rows.map(({ student, reportCard }) => (
                    <TableRow key={reportCard.id}>
                      <TableCell>
                        <div className="font-medium">{fullStudentName(student)}</div>
                        <div className="text-xs text-muted-foreground">{student.admissionNumber}</div>
                      </TableCell>
                      <TableCell className="text-center tabular-nums">{formatInt(reportCard.subjectsCount)}</TableCell>
                      <TableCell className="text-center tabular-nums">{formatInt(reportCard.overallTotal)}</TableCell>
                      <TableCell className="text-center tabular-nums">{formatAverage(reportCard.overallAverage)}</TableCell>
                      <TableCell className="text-center tabular-nums">{formatOrdinal(reportCard.overallPosition)}</TableCell>
                      <TableCell className="text-center tabular-nums">
                        {reportCard.attendanceDaysOpened === null
                          ? "—"
                          : `${reportCard.attendancePresent}/${reportCard.attendanceDaysOpened}`}
                      </TableCell>
                      {isFinalTerm ? (
                        <TableCell>
                          {/* Phase 8c / CP5a — the year average the decision is
                              usually made on, beside the choice. */}
                          {reportCard.cumulativeAverage !== null ? (
                            <div className="mb-1 text-xs text-muted-foreground">
                              Year avg {formatAverage(reportCard.cumulativeAverage)}
                              {reportCard.cumulativeTerms !== null
                                ? ` over ${reportCard.cumulativeTerms} term${reportCard.cumulativeTerms === 1 ? "" : "s"}`
                                : ""}
                            </div>
                          ) : null}
                          {promotionEditable ? (
                            <select
                              aria-label={`Promotion status for ${fullStudentName(student)}`}
                              className="h-8 rounded-md border bg-background px-2 text-sm"
                              value={reportCard.promotionStatus ?? ""}
                              disabled={savingPromotion === reportCard.id}
                              onChange={(e) =>
                                void onPromotionChange(
                                  reportCard.id,
                                  e.target.value === "" ? null : (e.target.value as PromotionStatusDto),
                                )
                              }
                            >
                              <option value="">Choose…</option>
                              {PROMOTION_OPTIONS.map(([value, label]) => (
                                <option key={value} value={value}>
                                  {label}
                                </option>
                              ))}
                            </select>
                          ) : reportCard.promotionStatus ? (
                            PROMOTION_STATUS_LABELS[reportCard.promotionStatus]
                          ) : (
                            <span className="text-muted-foreground">Not set</span>
                          )}
                        </TableCell>
                      ) : null}
                      <TableCell>
                        <WorkflowStatusBadge status={reportCard.status} />
                      </TableCell>
                      <TableCell>
                        <PdfStatusBadge status={reportCard.pdfStatus} />
                      </TableCell>
                      <TableCell>
                        <div className="flex items-center justify-end gap-2">
                          <Link
                            href={`${basePath}/${armId}/${reportCard.id}`}
                            className="rounded-md px-2 py-1 text-xs text-muted-foreground hover:bg-accent hover:text-foreground"
                          >
                            View
                          </Link>
                          {reportCard.pdfStatus === "GENERATED" && (
                            <Button
                              type="button"
                              variant="ghost"
                              size="sm"
                              onClick={() => void onDownload(reportCard.id)}
                              className="h-7 gap-1 px-2 text-xs text-emerald-700 hover:bg-emerald-50 hover:text-emerald-700"
                            >
                              <Download className="h-3.5 w-3.5" />
                              Download PDF
                            </Button>
                          )}
                          {canManage && (reportCard.pdfStatus === "GENERATED" || reportCard.pdfStatus === "FAILED") && (
                            <Button
                              type="button"
                              variant="ghost"
                              size="sm"
                              onClick={() => void onRegenerate(reportCard.id)}
                              className="h-7 gap-1 px-2 text-xs"
                            >
                              <RefreshCw className="h-3.5 w-3.5" />
                              Regenerate
                            </Button>
                          )}
                        </div>
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
          )}
        </>
      )}

      {/* Phase 5 / Slice 4. Below the board deliberately: the comment
          interprets the results and statuses shown above it, and the form
          teacher is already on this screen when comments are due. Accepting
          goes through the same PATCH the board's own workflow uses, so the
          board is refreshed afterwards rather than holding a stale card. */}
      {ready && rows.length > 0 ? (
        <FormComments
          termId={ready.termId}
          classArmId={armId}
          rows={rows}
          onAccepted={() => void refreshRows(ready.termId)}
        />
      ) : null}

      {ready && armStatus === "PRINCIPAL_APPROVED" ? (
        <ReleaseReportCardsDialog
          open={releaseOpen}
          armName={ready.armName}
          termName={ready.termName}
          cardCount={rows.length}
          busy={workflowBusy}
          onClose={() => setReleaseOpen(false)}
          onConfirm={onRelease}
        />
      ) : null}

      <ReopenModal open={reopenOpen} onClose={() => setReopenOpen(false)} onSubmit={onReopen} />
    </div>
  );
}

function BoardSkeleton() {
  return (
    <div className="flex flex-col gap-4">
      <div className="h-8 w-48 animate-pulse rounded bg-muted motion-reduce:animate-none" />
      <div className="overflow-hidden rounded-md border">
        {Array.from({ length: 5 }).map((_, i) => (
          <div key={i} className="flex items-center gap-4 border-b px-3 py-3 last:border-b-0">
            <div className="h-4 w-40 animate-pulse rounded bg-muted motion-reduce:animate-none" />
            <div className="ml-auto h-4 w-24 animate-pulse rounded bg-muted motion-reduce:animate-none" />
          </div>
        ))}
      </div>
    </div>
  );
}
