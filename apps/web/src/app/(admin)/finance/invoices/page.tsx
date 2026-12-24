"use client";

import { AlertTriangle, Loader2, RotateCcw } from "lucide-react";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { useCallback, useEffect, useRef, useState } from "react";

import {
  invoiceStatusLabel,
  invoicePayableBalance,
  type AcademicYearDto,
  type ClassArmDto,
  type InvoiceDto,
  type InvoiceStatus,
  type PreviewLineDto,
  type TermDto,
} from "@school-kit/types";

import { BillingAssistant } from "@/components/finance/billing-assistant";
import { CancelInvoiceDialog } from "@/components/finance/cancel-invoice-dialog";
import { GenerateInvoicesDialog } from "@/components/finance/generate-invoices-dialog";
import { ListExportMenu } from "@/components/shared/list-export-menu";
import { InlineAlert } from "@/components/shared/inline-alert";
import { PrerequisiteNotice } from "@/components/setup/prerequisite-notice";
import { PrintButton } from "@/components/shared/print-button";
import { Badge, type BadgeProps } from "@/components/ui/badge";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { usePendingTransferCounts } from "@/components/finance/pending-transfers";
import { hasPermission } from "@/lib/auth/has-permission";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { listAcademicYears, listTerms } from "@/lib/academic-years/academic-years-api";
import { useAuth } from "@/lib/auth/use-auth";
import { listClassArms } from "@/lib/class-arms/class-arms-api";
import type { CsvColumn } from "@/lib/csv-export";
import { currentSuffix, unambiguousCurrent } from "@/lib/finance/current-context";
import { financeErrorMessage, logFinanceError } from "@/lib/finance/error-copy";
import { formatKobo } from "@/lib/finance/format";
import { canCancelInvoice } from "@/lib/finance/invoice-cancel";
import {
  formatInvoiceDueDate,
  invoiceDisplayReference,
  invoiceReference,
  studentDisplayName,
  studentIdentityNote,
  studentSecondaryLabel,
} from "@/lib/finance/invoice-identity";
import { resolveInvoiceListView } from "@/lib/finance/invoice-list-state";
import { knownId, parseLedgerDeepLink } from "@/lib/finance/ledger-deep-link";
import { downloadInvoicePdf, downloadInvoicesZip, listInvoices, manageInvoiceLifecycle, MAX_BULK_INVOICE_DOWNLOAD, previewInvoices, type InvoiceLifecycleAction } from "@/lib/finance/invoices-api";

// Export reuses GET /invoices with the same filters currently applied to the
// list tab, looping the page number (limit 200/page) until every page is
// fetched — same permission-guarded endpoint, no new backend route. Capped
// at 100 pages (20,000 invoices) as a runaway-loop guard.
//
// Column order is bursar-first: the human identity a school employee opens
// the file to find leads, and the machine ids stay at the END rather than
// being removed — they are still what a developer or a support request needs
// to pin an exact row, they just no longer occupy the first thing you read.
const INVOICE_EXPORT_COLUMNS: CsvColumn<InvoiceDto>[] = [
  { header: "Student", accessor: (i) => studentDisplayName(i) },
  { header: "Admission number", accessor: (i) => i.admissionNumber ?? "" },
  { header: "Invoice reference", accessor: (i) => invoiceDisplayReference(i) },
  { header: "Kind", accessor: (i) => (i.kind === "SUPPLEMENTARY" ? "Supplementary" : i.kind === "HISTORY" ? "Cancelled history" : "Term") },
  { header: "Status", accessor: (i) => invoiceStatusLabel[i.status] },
  { header: "Total due", accessor: (i) => formatKobo(i.totalDue) },
  { header: "Paid", accessor: (i) => formatKobo(i.totalPaid) },
  { header: "Payable balance", accessor: (i) => formatKobo(invoicePayableBalance(i)) },
  { header: "Due date", accessor: (i) => i.dueDate ?? "" },
  { header: "Invoice ID", accessor: (i) => i.id },
  { header: "Student ID", accessor: (i) => i.studentId },
];

// Same status set as /finance/debtors and the invoice detail page — kept as
// three separate maps (not a shared constant) because each screen's status
// subset differs slightly and the type each keys off does too.
const STATUS_VARIANTS: Record<InvoiceStatus, BadgeProps["variant"]> = {
  DRAFT: "muted",
  ISSUED: "default",
  PARTIALLY_PAID: "warning",
  PAID: "success",
  OVERDUE: "destructive",
  CANCELLED: "muted",
  REFUNDED: "outline",
};

const SELECT_CLASSES =
  "h-9 rounded-md border border-input bg-background px-3 text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50";

type Tab = "generate" | "list";

const LINK_NOT_FOUND =
  "The term in this link could not be found for your school, so the list is not filtered. Choose a term above.";

const CLEANUP_OUTCOMES: Record<string, string> = {
  eligible: "Eligible",
  updated: "Completed",
  not_found: "Invoice unavailable",
  not_archived: "Invoice is not archived",
  already_archived: "Already archived",
  requires_cancelled: "Only cancelled invoices can be archived",
  requires_unused_draft: "Only an unissued draft can be deleted",
  financial_dependencies: "Financial activity requires this record to be kept",
  invoice_dependencies: "Linked records require this draft to be kept",
};

export default function InvoicesPage() {
  // Cancelling is `@Permissions("invoice.cancel")` on the server. Read the
  // signed-in user's grant here so the row action reflects it, rather than
  // offering the action and letting a 403 be the answer.
  const { permissions, roles } = useAuth();

  // ── Deep link from the finance dashboard (?tab=list&yearId=&termId=) ──
  // Read ONCE, on mount. See lib/finance/ledger-deep-link.ts for both rules:
  // only ids the API returned are used, and a linked term filters the list but
  // is never a choice for generation.
  const searchParams = useSearchParams();
  const [link] = useState(() => parseLedgerDeepLink(searchParams));
  // True until the linked term is resolved (or found unusable). While true the
  // list does not fetch — otherwise the whole-school ledger renders for a
  // moment before the filter lands, and a bursar following "this term's
  // ledger" briefly sees every term's.
  const [linkPending, setLinkPending] = useState(link.termId !== null);
  const linkUnresolved = useRef(link.termId !== null);
  const linkYear = useRef<string | null>(null);
  const [linkNotice, setLinkNotice] = useState<string | null>(null);
  // The current term came from the link, not from the picker on this page.
  const [termFromLink, setTermFromLink] = useState(false);
  // Shown on the Generate tab after a link-sourced term was cleared there.
  const [generateTermCleared, setGenerateTermCleared] = useState(false);

  const finishLink = useCallback((notice?: string) => {
    linkUnresolved.current = false;
    setLinkPending(false);
    if (notice) setLinkNotice(notice);
  }, []);
  // Reference data
  const [years, setYears] = useState<AcademicYearDto[]>([]);
  const [arms, setArms] = useState<ClassArmDto[]>([]);
  // Reference-data failure is tracked SEPARATELY from the invoice fetch: an
  // empty "Class" dropdown because /class-arms 500'd looks identical to a
  // school that has not set up any classes, and the two need different advice.
  const [referenceError, setReferenceError] = useState<string | null>(null);
  const [referenceLoading, setReferenceLoading] = useState(true);

  // Picker state (shared between generate and list tabs)
  const [yearId, setYearId] = useState("");
  const [terms, setTerms] = useState<TermDto[]>([]);
  const [termId, setTermId] = useState("");
  const [armId, setArmId] = useState("");

  // Generate tab
  const [dueDate, setDueDate] = useState("");
  const [preview, setPreview] = useState<PreviewLineDto[] | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [generateResult, setGenerateResult] = useState<{ created: number; skipped: number } | null>(null);
  const [generateError, setGenerateError] = useState<string | null>(null);

  // List tab
  const [tab, setTab] = useState<Tab>(link.openList ? "list" : "generate");
  const [view, setView] = useState<"register" | "active" | "archived">("register");
  const archived = view === "archived";
  const [studentSearch, setStudentSearch] = useState("");
  const [statusFilter, setStatusFilter] = useState<InvoiceStatus | "">("");
  const [invoices, setInvoices] = useState<InvoiceDto[]>([]);
  const canReadTransfers = roles.some((role) => ["owner", "admin", "bursar"].includes(role.key)) && hasPermission(permissions, "payment.read");
  const pendingTransfers = usePendingTransferCounts(canReadTransfers && tab === "list" ? invoices.map(({ id }) => id) : []);

  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(1);
  const [listLoading, setListLoading] = useState(false);
  const [listError, setListError] = useState<string | null>(null);
  // Bumped by the retry button to re-run the list effect with identical filters.
  const [listReloadKey, setListReloadKey] = useState(0);
  const [exportError, setExportError] = useState<string | null>(null);
  // Bulk PDF download: the ticked rows (kept across pages until the filters
  // change) and what the download is doing.
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [zipBusy, setZipBusy] = useState(false);
  const [zipError, setZipError] = useState<string | null>(null);
  const [cleanupAction, setCleanupAction] = useState<InvoiceLifecycleAction>("archive");
  const [cleanup, setCleanup] = useState<{ action: InvoiceLifecycleAction; outcomes: Array<{ id: string; outcome: string }>; done: boolean } | null>(null);
  const [cleanupReason, setCleanupReason] = useState("");
  const [cleanupBusy, setCleanupBusy] = useState(false);
  const [cleanupError, setCleanupError] = useState("");

  async function previewCleanup() {
    const ids = [...selected];
    setCleanupBusy(true);
    setCleanupError("");
    setCleanupReason("");
    try {
      setCleanup({ action: cleanupAction, outcomes: await manageInvoiceLifecycle(ids, cleanupAction), done: false });
    } catch (error) {
      setCleanupError(financeErrorMessage(error));
    } finally {
      setCleanupBusy(false);
    }
  }

  async function applyCleanup() {
    if (!cleanup || cleanupBusy || cleanupReason.trim().length < 5) return;
    setCleanupBusy(true);
    setCleanupError("");
    try {
      const eligibleIds = cleanup.outcomes.filter(({ outcome }) => outcome === "eligible").map(({ id }) => id);
      const outcomes = await manageInvoiceLifecycle(eligibleIds, cleanup.action, cleanupReason.trim());
      const changes = new Map(outcomes.map((item) => [item.id, item]));
      setCleanup({ ...cleanup, outcomes: cleanup.outcomes.map((item) => changes.get(item.id) ?? item), done: true });
      setSelected(new Set());
      setListReloadKey((key) => key + 1);
    } catch (error) {
      setCleanupError(financeErrorMessage(error));
      setListReloadKey((key) => key + 1);
    } finally {
      setCleanupBusy(false);
    }
  }


  // Load reference data on mount
  const loadReferenceData = useCallback(() => {
    setReferenceLoading(true);
    setReferenceError(null);
    Promise.all([listAcademicYears(), listClassArms()])
      .then(([loadedYears, loadedArms]) => {
        setYears(loadedYears);
        setArms(loadedArms);
        // Academic YEAR only. The year never reaches the generation request
        // (which takes termId + classArmId) — it only narrows which terms are
        // listed — so landing on the current one saves a click and cannot
        // cause anything to be billed. The TERM is deliberately NOT
        // defaulted: see lib/finance/current-context.ts for why, and for the
        // existing repo decision it follows.
        //
        // A deep link's year takes precedence — but only if it is one of this
        // school's years. The term is resolved once that year's terms load.
        if (linkUnresolved.current) {
          const linkedYearId = knownId(link.yearId, loadedYears);
          if (linkedYearId) {
            linkYear.current = linkedYearId;
            setYearId(linkedYearId);
            return;
          }
          finishLink(LINK_NOT_FOUND);
        }
        const current = unambiguousCurrent(loadedYears);
        if (current) setYearId((existing) => existing || current.id);
      })
      .catch((e) => {
        logFinanceError("reference data", e);
        setReferenceError(financeErrorMessage(e));
        // The reference-data alert already explains the failure; stop holding
        // the list back for a link that cannot be resolved.
        if (linkUnresolved.current) finishLink();
      })
      .finally(() => setReferenceLoading(false));
  }, [link.yearId, finishLink]);

  useEffect(loadReferenceData, [loadReferenceData]);

  // Load terms when academic year changes
  useEffect(() => {
    setTermId("");
    setTerms([]);
    if (!yearId) return;
    listTerms(yearId)
      .then((rows) => {
        setTerms(rows);
        if (linkUnresolved.current && linkYear.current === yearId) {
          const linkedTermId = knownId(link.termId, rows);
          if (linkedTermId) {
            setTermId(linkedTermId);
            setTermFromLink(true);
            finishLink();
          } else {
            finishLink(LINK_NOT_FOUND);
          }
        }
      })
      .catch((e) => {
        logFinanceError("listTerms", e);
        setTerms([]);
        setReferenceError(financeErrorMessage(e));
        if (linkUnresolved.current) finishLink();
      });
  }, [yearId, link.termId, finishLink]);

  // Reset downstream state when term/arm changes
  useEffect(() => {
    setPreview(null);
    setGenerateResult(null);
    setGenerateError(null);
  }, [termId, armId]);

  // Load invoices list when tab, term, arm, status, or page changes
  useEffect(() => {
    if (tab !== "list" || linkPending) return;
    let cancelled = false;
    setListLoading(true);
    setListError(null);
    listInvoices({
      termId: termId || undefined,
      classArmId: armId || undefined,
      status: statusFilter || undefined,
      archived,
      unpaid: view === "active",
      search: studentSearch.trim().length >= 2 ? studentSearch.trim() : undefined,
      page,
      limit: 50,
    })
      .then((r) => {
        if (cancelled) return;
        setInvoices(r.data);
        setTotal(r.total);
      })
      .catch((e) => {
        if (cancelled) return;
        logFinanceError("listInvoices", e);
        // Rows are cleared so no STALE data is presented as current, but the
        // error is recorded so the table renders a failure — never the bare
        // emptiness claim this used to fall through to (F-05).
        setInvoices([]);
        setTotal(0);
        setListError(financeErrorMessage(e));
      })
      .finally(() => {
        if (!cancelled) setListLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [tab, termId, armId, statusFilter, view, archived, studentSearch, page, listReloadKey, linkPending]);

  const pickerReady = !!termId && !!armId;

  // A link-sourced term is cleared when the Generate tab is opened, so the
  // bursar picks the term they are about to bill. The link's term is often the
  // dashboard's isCurrent default, and lib/finance/current-context.ts is the
  // standing decision that generation never starts from one. The confirmation
  // dialog (F-34) names the term too, but a dialog that restates a guessed
  // term is a weaker gate than never guessing it.
  function changeTab(next: Tab) {
    if (next === "generate" && termFromLink) {
      setTermId("");
      setTermFromLink(false);
      setGenerateTermCleared(true);
    }
    setTab(next);
  }

  function chooseTerm(nextTermId: string) {
    setTermId(nextTermId);
    setTermFromLink(false);
    setGenerateTermCleared(false);
  }

  const listView = resolveInvoiceListView({
    loading: listLoading || (tab === "list" && linkPending),
    error: listError,
    rowCount: invoices.length,
    statusFilter,
    statusLabel: statusFilter ? invoiceStatusLabel[statusFilter] : "",
  });

  // The rows every export format writes: the whole filtered list, every page.
  async function fetchExportRows(): Promise<InvoiceDto[]> {
    setExportError(null);
    try {
      const rows: InvoiceDto[] = [];
      let exportPage = 1;
      let seenTotal = Infinity;
      while (rows.length < seenTotal && exportPage <= 100) {
        const res = await listInvoices({
          termId: termId || undefined,
          classArmId: armId || undefined,
          status: statusFilter || undefined,
          archived,
          unpaid: view === "active",
          search: studentSearch.trim().length >= 2 ? studentSearch.trim() : undefined,
          page: exportPage,
          limit: 200,
        });
        rows.push(...res.data);
        seenTotal = res.total;
        exportPage += 1;
      }
      return rows;
    } catch (e) {
      // A half-fetched export must not be written to a file the bursar would
      // then reconcile against — fail loudly and download nothing (the throw
      // stops every format, not just CSV).
      logFinanceError("invoice export", e);
      setExportError(financeErrorMessage(e));
      throw e;
    }
  }

  // Switching filters starts a fresh selection: ticks from another term or
  // class would otherwise ride along invisibly into the next download.
  useEffect(() => {
    setSelected(new Set());
  }, [termId, armId, statusFilter, view, archived, studentSearch]);

  async function runZip(getIds: () => Promise<string[]>) {
    setZipBusy(true);
    setZipError(null);
    try {
      const ids = await getIds();
      if (ids.length === 0) return;
      if (ids.length > MAX_BULK_INVOICE_DOWNLOAD) {
        setZipError(`That is ${ids.length} invoices; one zip carries at most ${MAX_BULK_INVOICE_DOWNLOAD}. Narrow the term, class or status and try again.`);
        return;
      }
      await downloadInvoicesZip(ids);
    } catch (e) {
      logFinanceError("invoice zip download", e);
      setZipError(financeErrorMessage(e));
    } finally {
      setZipBusy(false);
    }
  }

  const pageIds = invoices.map((inv) => inv.id);
  const allOnPageSelected = pageIds.length > 0 && pageIds.every((id) => selected.has(id));
  function toggleOne(id: string) {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }
  function togglePage() {
    setSelected((prev) => {
      const next = new Set(prev);
      for (const id of pageIds) {
        if (allOnPageSelected) next.delete(id);
        else next.add(id);
      }
      return next;
    });
  }

  async function handlePreview() {
    if (!pickerReady) return;
    setPreviewLoading(true);
    setPreview(null);
    setGenerateResult(null);
    setGenerateError(null);
    try {
      const rows = await previewInvoices({ termId, classArmId: armId });
      setPreview(rows);
    } catch (e) {
      logFinanceError("previewInvoices", e);
      setGenerateError(financeErrorMessage(e));
    } finally {
      setPreviewLoading(false);
    }
  }

  // F-34: the page no longer holds a path to the mutation at all. Generation
  // is reachable only through <GenerateInvoicesDialog>, which owns the review
  // gate; this just records what the confirmed run reported.
  function handleGenerated(result: { created: number; skipped: number }) {
    setGenerateResult(result);
    setGenerateError(null);
    setPreview(null);
    // The list tab is now stale — a confirmed run has changed what it shows.
    setListReloadKey((k) => k + 1);
  }

  const previewTotalDue = preview?.reduce((s, r) => s + r.totalDue, 0) ?? 0;

  const selectedTerm = terms.find((t) => t.id === termId);
  const selectedArm = arms.find((a) => a.id === armId);

  return (
    <div className="schoolkit-workspace mx-auto max-w-7xl space-y-6 py-3 sm:py-5">
      <h1 className="finance-page-heading font-serif text-2xl font-medium tracking-tight text-foreground">Invoices</h1>
      <BillingAssistant onIssued={() => setListReloadKey((k) => k + 1)} />

      {/* The two ways a fee run here silently produces nothing. With no fees
          priced, GET /invoices/arm/preview returns an empty list; with no
          students enrolled, there is nobody to bill. Both cases currently
          look identical to a successful run of zero invoices, which is the
          worst possible feedback for a bursar who has just pressed Generate.
          Neither notice disables the form — a school mid-setup can still
          preview, and both vanish as soon as the step is done. */}
      <PrerequisiteNotice
        stepKey="students"
        because="Add your students first, then enrol them into classes before generating invoices."
      />
      <PrerequisiteNotice
        stepKey="fee-catalog"
        because="No fees are priced yet, so generating invoices here would bill nobody."
      />
      <PrerequisiteNotice
        stepKey="enrollments"
        because="No students are in a class this term, so there is nobody to invoice."
      />

      {referenceError && (
        <InlineAlert
          title="Could not load academic information"
          className="print:hidden"
          action={{ label: "Try again", onClick: loadReferenceData }}
        >
          Could not load the school&rsquo;s years, terms and classes. {referenceError}
        </InlineAlert>
      )}

      {/* Term + arm picker */}
      {referenceLoading ? (
        <div className="flex min-h-20 items-center gap-2 rounded-lg border bg-card px-4 text-sm text-muted-foreground" role="status">
          <Loader2 className="h-4 w-4 animate-spin" aria-hidden />
          Loading school years, terms and classes…
        </div>
      ) : <div className="flex flex-wrap items-end gap-3 print:hidden">
        <div>
          <label htmlFor="invoice-year" className="mb-1 block text-sm font-medium text-foreground">
            Academic year
          </label>
          <select
            id="invoice-year"
            className={SELECT_CLASSES}
            value={yearId}
            onChange={(e) => {
              setYearId(e.target.value);
              setTermFromLink(false);
            }}
          >
            <option value="">Choose an academic year</option>
            {years.map((y) => (
              <option key={y.id} value={y.id}>
                {y.label}
                {currentSuffix(y.isCurrent)}
              </option>
            ))}
          </select>
        </div>

        <div>
          <label htmlFor="invoice-term" className="mb-1 block text-sm font-medium text-foreground">
            Term
          </label>
          <select
            id="invoice-term"
            className={SELECT_CLASSES}
            disabled={!yearId}
            value={termId}
            onChange={(e) => chooseTerm(e.target.value)}
          >
            <option value="">{yearId ? "Choose a term" : "Choose an academic year first"}</option>
            {terms.map((t) => (
              <option key={t.id} value={t.id}>
                {t.name}
                {currentSuffix(t.isCurrent)}
              </option>
            ))}
          </select>
        </div>

        <div>
          <label htmlFor="invoice-arm" className="mb-1 block text-sm font-medium text-foreground">
            Class
          </label>
          <select
            id="invoice-arm"
            className={SELECT_CLASSES}
            value={armId}
            onChange={(e) => setArmId(e.target.value)}
          >
            <option value="">Choose a class</option>
            {arms.map((a) => (
              <option key={a.id} value={a.id}>{a.name}</option>
            ))}
          </select>
        </div>
      </div>}

      {linkNotice && (
        <InlineAlert title="Link term not found" className="print:hidden">
          {linkNotice}
        </InlineAlert>
      )}

      <Tabs value={tab} onValueChange={(v) => changeTab(v as Tab)}>
        <TabsList className="print:hidden">
          <TabsTrigger value="generate">Generate</TabsTrigger>
          <TabsTrigger value="list">Invoice list</TabsTrigger>
        </TabsList>

        {/* ── Generate tab ── */}
        <TabsContent value="generate" className="space-y-4">
          {generateTermCleared && !termId && (
            <p role="status" className="rounded-md border border-dashed bg-muted/40 px-3 py-2 text-sm text-muted-foreground">
              The term from the finance dashboard only filtered the invoice list. Choose the term you
              want to bill above before generating.
            </p>
          )}
          <div className="flex flex-wrap items-end gap-3">
            <div>
              <label htmlFor="invoice-due-date" className="mb-1 block text-sm font-medium text-foreground">
                Due date (optional)
              </label>
              <input
                id="invoice-due-date"
                type="date"
                className={SELECT_CLASSES}
                value={dueDate}
                onChange={(e) => setDueDate(e.target.value)}
              />
            </div>

            <Button variant="outline" disabled={!pickerReady || previewLoading} onClick={handlePreview}>
              {previewLoading ? "Loading…" : "Preview"}
            </Button>

            {/* F-34: the trigger receives `open`, never the mutation. The
                review dialog restates arm, term, count and naira total before
                anything is billed — which also defuses the shared-picker
                hazard, since the arm/term about to be billed is named at the
                moment of confirming rather than assumed from a control the
                bursar may have changed on the List tab. */}
            <GenerateInvoicesDialog onGenerated={handleGenerated}>
              {(open, busy) => (
                <Button
                  disabled={!pickerReady || busy || !selectedTerm || !selectedArm}
                  onClick={() =>
                    selectedTerm &&
                    selectedArm &&
                    open({
                      termId,
                      classArmId: armId,
                      armName: selectedArm.name,
                      termName: selectedTerm.name,
                      dueDate: dueDate || undefined,
                    })
                  }
                >
                  {busy ? "Creating…" : "Generate invoices"}
                </Button>
              )}
            </GenerateInvoicesDialog>
          </div>

          {pickerReady && selectedTerm && selectedArm && (
            <p className="text-sm text-muted-foreground">
              Invoices will be created for every enrolled student in{" "}
              <strong className="text-foreground">{selectedArm.name}</strong> for{" "}
              <strong className="text-foreground">{selectedTerm.name}</strong>. Students who
              already have an invoice for this term are skipped unless it was cancelled.
            </p>
          )}

          {generateError && (
            <p role="alert" className="text-sm text-destructive">{generateError}</p>
          )}

          {generateResult && (
            <div className="flex flex-wrap items-center justify-between gap-3 rounded-md border border-emerald-200 bg-emerald-50 px-4 py-3 text-sm text-emerald-700 dark:border-emerald-900 dark:bg-emerald-950 dark:text-emerald-300">
              <span>Done — {generateResult.created} invoice{generateResult.created === 1 ? "" : "s"}{" "}
              created, {generateResult.skipped} skipped (already issued).</span>
              <Button type="button" size="sm" variant="outline" onClick={() => changeTab("list")}>View invoices</Button>
            </div>
          )}

          {preview && (
            <div className="space-y-2">
              <p className="text-sm text-muted-foreground">
                Advisory preview — {preview.length} student{preview.length === 1 ? "" : "s"}. Clicking
                &ldquo;Generate invoices&rdquo; recomputes from current fee catalog.
              </p>
              <div className="overflow-x-auto rounded-lg border">
                <Table stackOnMobile>
                  <TableHeader>
                    <TableRow>
                      <TableHead>Student</TableHead>
                      <TableHead className="text-right">Fee items</TableHead>
                      <TableHead className="text-right">Charges</TableHead>
                      <TableHead className="text-right">Gross</TableHead>
                      <TableHead className="text-right">Discount</TableHead>
                      <TableHead className="text-right">Due</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {preview.map((row) => (
                      <TableRow key={row.studentId}>
                        <TableCell className="max-w-[18rem]">
                          <span className="block break-words font-medium text-foreground">
                            {studentDisplayName(row)}
                          </span>
                          {studentSecondaryLabel(row) && (
                            <span className="block text-xs text-muted-foreground">
                              {studentSecondaryLabel(row)}
                            </span>
                          )}
                        </TableCell>
                        <TableCell className="text-right">{row.feeItemCount}</TableCell>
                        <TableCell className="text-right">{row.chargeCount}</TableCell>
                        <TableCell className="text-right font-mono tabular-nums">{formatKobo(row.totalAmount)}</TableCell>
                        <TableCell className="text-right font-mono tabular-nums text-destructive">
                          {row.totalDiscount > 0 ? `−${formatKobo(row.totalDiscount)}` : "—"}
                        </TableCell>
                        <TableCell className="text-right font-mono tabular-nums font-medium">
                          {formatKobo(row.totalDue)}
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                  <tfoot className="border-t bg-muted/40 font-medium">
                    <tr>
                      <td colSpan={5} className="p-4 text-right">Total due</td>
                      <td className="p-4 text-right font-mono tabular-nums">{formatKobo(previewTotalDue)}</td>
                    </tr>
                  </tfoot>
                </Table>
              </div>
            </div>
          )}

          {!preview && !previewLoading && !generateResult && pickerReady && (
            <p className="text-sm text-muted-foreground">
              Click &ldquo;Preview&rdquo; to see projected totals before generating.
            </p>
          )}

          {!pickerReady && (
            <p className="text-sm text-muted-foreground">
              Choose an academic year, a term and a class above to continue.
            </p>
          )}
        </TabsContent>

        {/* ── List tab ── */}
        <TabsContent value="list" className="space-y-4">
          <div className="flex flex-wrap items-end gap-3 print:hidden">
            <label className="grid gap-1 text-sm">Invoice view
              <select className={SELECT_CLASSES} value={view}
                onChange={(e) => { setView(e.target.value as typeof view); setStatusFilter(""); setPage(1); }}>
                <option value="register">Current register</option>
                <option value="active">Active payable invoices</option>
                <option value="archived">Archived invoices</option>
              </select>
            </label>
            <label className="grid gap-1 text-sm">Student name or admission number
              <input className={SELECT_CLASSES} value={studentSearch} maxLength={100}
                onChange={(event) => { setStudentSearch(event.target.value); setPage(1); }} />
            </label>
            <div>
              <label htmlFor="invoice-status" className="mb-1 block text-sm font-medium text-foreground">
                Status
              </label>
              <select
                id="invoice-status"
                className={SELECT_CLASSES}
                disabled={view === "active"}
                value={statusFilter}
                onChange={(e) => { setStatusFilter(e.target.value as InvoiceStatus | ""); setPage(1); }}
              >
                <option value="">All statuses</option>
                {(Object.keys(invoiceStatusLabel) as InvoiceStatus[]).map((s) => (
                  <option key={s} value={s}>{invoiceStatusLabel[s]}</option>
                ))}
              </select>
            </div>
            <div className="flex gap-2">
              {hasPermission(permissions, "export.table") && <ListExportMenu
                title="Invoices"
                csvFilename="invoices.csv"
                columns={INVOICE_EXPORT_COLUMNS}
                getRows={fetchExportRows}
                disabled={invoices.length === 0}
              />}
              {hasPermission(permissions, "export.table") && (
                <PrintButton disabled={invoices.length === 0} />
              )}
            </div>
          </div>

          {hasPermission(permissions, "export.table") && (
          <div className="flex flex-wrap items-center gap-2 print:hidden">
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={zipBusy || selected.size === 0}
              onClick={() => void runZip(async () => [...selected])}
            >
              {zipBusy ? "Preparing…" : `Download selected (${selected.size}) as zip`}
            </Button>
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={zipBusy || invoices.length === 0}
              onClick={() => void runZip(async () => (await fetchExportRows()).map((row) => row.id))}
            >
              {zipBusy ? "Preparing…" : `Download all ${total} matching as zip`}
            </Button>
            <span className="text-xs text-muted-foreground">One PDF per invoice, at most {MAX_BULK_INVOICE_DOWNLOAD} per zip.</span>
          </div>
          )}
          {hasPermission(permissions, "invoice.cancel") && (
            <div className="flex flex-wrap items-end gap-2 print:hidden">
              <label className="grid gap-1 text-sm">Manage selected invoices
                <select className={SELECT_CLASSES} value={cleanupAction} onChange={(event) => setCleanupAction(event.target.value as InvoiceLifecycleAction)}>
                  <option value="archive">Archive cancelled invoices</option>
                  <option value="restore">Restore to the cancelled register</option>
                  <option value="delete-draft">Permanently delete unused drafts</option>
                </select>
              </label>
              <Button type="button" variant="outline" disabled={!selected.size || selected.size > 50 || cleanupBusy}
                onClick={() => void previewCleanup()}>Preview cleanup</Button>
              {selected.size > 50 && <p className="text-sm">Select up to 50 invoices for cleanup.</p>}
            </div>
          )}
          {cleanupError && !cleanup && <p role="alert" className="text-sm text-destructive">{cleanupError}</p>}
          <Dialog open={cleanup !== null} onOpenChange={(open) => { if (!open && !cleanupBusy) setCleanup(null); }}>
            <DialogContent className="max-h-[90dvh] w-[calc(100%_-_2rem)] overflow-y-auto rounded-xl">
              <DialogHeader>
                <DialogTitle>{cleanup?.done ? "Invoice cleanup results" : cleanup?.action === "delete-draft" ? "Confirm permanent draft deletion" : "Confirm invoice cleanup"}</DialogTitle>
                <DialogDescription>Archival keeps the invoice and audit history. Restoring an invoice keeps it cancelled. Deletion is permanent and applies only to unused drafts.</DialogDescription>
              </DialogHeader>
              <ul className="space-y-1 text-sm" aria-live="polite">
                {cleanup?.outcomes.map(({ id, outcome }) => <li key={id}>{invoiceReference(id)} · {CLEANUP_OUTCOMES[outcome] ?? outcome}</li>)}
              </ul>
              {cleanupError && cleanup && <p role="alert" className="text-sm text-destructive">{cleanupError}</p>}
              {cleanup && !cleanup.done && cleanup.outcomes.some((item) => item.outcome === "eligible") && (
                <>
                  <label className="grid gap-1 text-sm">Reason for audit history
                    <textarea className="rounded border bg-background p-2" value={cleanupReason} maxLength={500}
                      onChange={(event) => setCleanupReason(event.target.value)} />
                  </label>
                  <Button type="button" variant={cleanup.action === "delete-draft" ? "destructive" : "default"}
                    disabled={cleanupBusy || cleanupReason.trim().length < 5} onClick={() => void applyCleanup()}>
                    {cleanupBusy ? "Saving…" : cleanup.action === "delete-draft" ? "Permanently delete eligible drafts" : "Confirm eligible changes"}
                  </Button>
                </>
              )}
            </DialogContent>
          </Dialog>
          {zipError && (
            <p role="alert" className="text-sm text-destructive print:hidden">
              Nothing was downloaded. {zipError}
            </p>
          )}

          {exportError && (
            <p role="alert" className="text-sm text-destructive print:hidden">
              Export failed — nothing was downloaded. {exportError}
            </p>
          )}

          <div role="region" aria-label="Invoice register table" tabIndex={0} className="finance-table-scroll rounded-lg border">
            <Table stackOnMobile>
              <TableHeader>
                <TableRow>
                  <TableHead className="w-8 print:hidden">
                    <input
                      type="checkbox"
                      aria-label="Select all invoices on this page"
                      checked={allOnPageSelected}
                      disabled={pageIds.length === 0}
                      onChange={togglePage}
                    />
                  </TableHead>
                  <TableHead>Student</TableHead>
                  <TableHead>Reference</TableHead>
                  <TableHead>Status</TableHead>
                  <TableHead className="text-right">Total due</TableHead>
                  <TableHead className="text-right">Paid</TableHead>
                  <TableHead className="text-right">Payable balance</TableHead>
                  <TableHead>Due date</TableHead>
                  <TableHead className="w-40 print:hidden" />
                </TableRow>
              </TableHeader>
              <TableBody>
                {listView.kind === "loading" && (
                  <TableRow>
                    <TableCell colSpan={9} className="py-6 text-center text-muted-foreground">
                      Loading invoices…
                    </TableCell>
                  </TableRow>
                )}

                {listView.kind === "error" && (
                  <TableRow>
                    <TableCell colSpan={9} className="py-8">
                      <div role="alert" className="mx-auto flex max-w-md flex-col items-center gap-3 text-center">
                        <AlertTriangle className="h-6 w-6 text-destructive" aria-hidden />
                        <div>
                          <p className="font-medium text-foreground">Could not load invoices</p>
                          <p className="text-sm text-muted-foreground">{listView.message}</p>
                          <p className="mt-1 text-sm text-muted-foreground">
                            This is not the same as having no invoices — nothing about this
                            term&rsquo;s billing has been confirmed.
                          </p>
                        </div>
                        <Button variant="outline" size="sm" onClick={() => setListReloadKey((k) => k + 1)}>
                          <RotateCcw className="mr-1 h-4 w-4" aria-hidden />
                          Try again
                        </Button>
                      </div>
                    </TableCell>
                  </TableRow>
                )}

                {listView.kind === "empty" && (
                  <TableRow>
                    <TableCell colSpan={9} className="py-8 text-center">
                      <p className="font-medium text-foreground">No invoices yet</p>
                      <p className="text-sm text-muted-foreground">
                        Nothing has been billed for this selection. Use the{" "}
                        <strong>Generate</strong> tab to create invoices for a class.
                      </p>
                    </TableCell>
                  </TableRow>
                )}

                {listView.kind === "filtered-empty" && (
                  <TableRow>
                    <TableCell colSpan={9} className="py-8 text-center">
                      <p className="font-medium text-foreground">
                        No &ldquo;{listView.statusLabel}&rdquo; invoices here
                      </p>
                      <p className="text-sm text-muted-foreground">
                        Invoices may still exist under a different status.
                      </p>
                      <Button
                        variant="outline"
                        size="sm"
                        className="mt-3"
                        onClick={() => { setStatusFilter(""); setPage(1); }}
                      >
                        Show all statuses
                      </Button>
                    </TableCell>
                  </TableRow>
                )}

                {listView.kind === "rows" &&
                  invoices.map((inv) => (
                    <TableRow key={inv.id}>
                      <TableCell className="w-8 print:hidden">
                        <input
                          type="checkbox"
                          aria-label={`Select invoice ${invoiceDisplayReference(inv)}`}
                          checked={selected.has(inv.id)}
                          onChange={() => toggleOne(inv.id)}
                        />
                      </TableCell>
                      {/* Human identity leads the row — this column used to be a
                          truncated UUID (F-04). max-w + break-words so a long
                          Nigerian name wraps inside its cell instead of pushing
                          the amount columns off screen. */}
                      <TableCell className="max-w-[16rem]">
                        <Link
                          href={`/finance/invoices/${inv.id}`}
                          className="block break-words font-medium text-foreground underline-offset-2 hover:underline"
                        >
                          {studentDisplayName(inv)}
                        </Link>
                        {studentSecondaryLabel(inv) && (
                          <span className="block text-xs text-muted-foreground">
                            {studentSecondaryLabel(inv)}
                          </span>
                        )}
                        {studentIdentityNote(inv) && (
                          <span className="block text-xs text-muted-foreground">{studentIdentityNote(inv)}</span>
                        )}
                      </TableCell>
                      <TableCell className="font-mono text-xs text-muted-foreground">
                        {invoiceDisplayReference(inv)}
                        {inv.kind === "SUPPLEMENTARY" && (
                          <span className="mt-0.5 block font-sans text-foreground">Supplementary</span>
                        )}
                      </TableCell>
                      <TableCell>
                        <Badge variant={STATUS_VARIANTS[inv.status]}>{inv.archivedAt ? "Archived" : invoiceStatusLabel[inv.status]}</Badge>
                      {inv.hasApprovedAdjustment ? <Badge variant="secondary">Adjusted</Badge> : null}
                        {Boolean(pendingTransfers?.[inv.id]) && <Link className="mt-1 block text-xs font-semibold text-primary underline"
                          href={`/finance/bank-transfers?invoiceId=${inv.id}`}>{pendingTransfers?.[inv.id]} awaiting verification</Link>}
                      </TableCell>
                      <TableCell className="text-right font-mono tabular-nums">{formatKobo(inv.totalDue)}</TableCell>
                      <TableCell className="text-right font-mono tabular-nums text-emerald-700 dark:text-emerald-400">
                        {formatKobo(inv.totalPaid)}
                      </TableCell>
                      <TableCell className="text-right tabular-nums" data-finance-balance={
                        inv.status === "OVERDUE" ? "overdue" : inv.status === "PAID" ? "paid" :
                          ["ISSUED", "PARTIALLY_PAID"].includes(inv.status) && inv.totalDue > inv.totalPaid ? "outstanding" : undefined
                      }>{formatKobo(invoicePayableBalance(inv))}</TableCell>
                      <TableCell className="whitespace-nowrap text-muted-foreground">{formatInvoiceDueDate(inv.dueDate)}</TableCell>
                      <TableCell className="text-right print:hidden">
                        <div className="flex justify-end gap-3">
                          {/* Client navigation (F-32): a raw <a href> here forced a
                              full document reload, discarding the loaded filters. */}
                          <Link
                            href={`/finance/invoices/${inv.id}`}
                            className="text-xs text-primary underline hover:text-primary/80"
                          >
                            View
                          </Link>
                          <button
                            type="button"
                            className="text-xs text-primary underline hover:text-primary/80"
                            onClick={() => void downloadInvoicePdf(inv.id).catch((e) => setZipError(financeErrorMessage(e)))}
                          >
                            PDF
                          </button>
                          {canCancelInvoice(inv.status, permissions) && (
                            <CancelInvoiceDialog
                              onCancelled={(updated) =>
                                setInvoices((prev) =>
                                  prev.map((row) => (row.id === updated.id ? updated : row)),
                                )
                              }
                            >
                              {(open, busy) => (
                                <button
                                  type="button"
                                  disabled={busy}
                                  onClick={() => open(inv)}
                                  className="text-xs text-destructive underline hover:text-destructive/80 disabled:opacity-50"
                                >
                                  Cancel invoice…
                                </button>
                              )}
                            </CancelInvoiceDialog>
                          )}
                        </div>
                      </TableCell>
                    </TableRow>
                  ))}
              </TableBody>
            </Table>
          </div>

          {/* Pagination */}
          {listView.kind === "rows" && total > 50 && (
            <div className="flex items-center gap-3 text-sm print:hidden">
              <Button variant="outline" size="sm" disabled={page <= 1} onClick={() => setPage((p) => p - 1)}>
                ← Prev
              </Button>
              <span className="text-muted-foreground">
                Page {page} of {Math.ceil(total / 50)} ({total} total)
              </span>
              <Button
                variant="outline"
                size="sm"
                disabled={page >= Math.ceil(total / 50)}
                onClick={() => setPage((p) => p + 1)}
              >
                Next →
              </Button>
            </div>
          )}
        </TabsContent>
      </Tabs>
    </div>
  );
}
