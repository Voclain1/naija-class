"use client";

import { InvoicePendingTransfers } from "@/components/finance/pending-transfers";
import { PublicPaymentLinks } from "@/components/finance/public-payment-links";
import { StaffInstallmentRequests } from "./installment-requests";
import { useEffect, useState, type MouseEvent } from "react";
import { useParams, useRouter } from "next/navigation";
import Link from "next/link";
import { Archive, Copy, Link2, MessageCircle, Receipt, RefreshCw } from "lucide-react";

import {
  invoiceStatusLabel,
  invoicePayableBalance,
  paymentStatusLabel,
  type CreatePaymentPlanInput,
  type InvoiceDto,
  type InvoiceStatus,
  type ManualPaymentMethod,
  type PaymentDto,
  type PaymentPlanDto,
  type PaymentLinkStateDto,
  type PublicPaymentLinkCreatedDto,
  type PaymentStatus,
  type StudentDetailDto,
  type TermDto,
} from "@school-kit/types";
import { buildNoRecipientWhatsAppUrl } from "@school-kit/types";

import { CancelInvoiceDialog } from "@/components/finance/cancel-invoice-dialog";
import { ReceiptActions } from "@/components/finance/receipt-actions";
import { InlineAlert } from "@/components/shared/inline-alert";
import { Badge, type BadgeProps } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { listTerms } from "@/lib/academic-years/academic-years-api";
import { useAuth } from "@/lib/auth/use-auth";
import { formatKobo } from "@/lib/finance/format";
import { canCancelInvoice, hasPermission } from "@/lib/finance/invoice-cancel";
import { financeErrorMessage, logFinanceError } from "@/lib/finance/error-copy";
import { archiveLegacyPaymentRequest, createPublicPaymentLink, downloadInvoicePdf, getInvoice, getLegacyPaymentRequest, previewRegenerateCancelledInvoice, regenerateCancelledInvoice, revokePublicPaymentLink } from "@/lib/finance/invoices-api";
import { InvoiceAdjustmentsPanel } from "@/components/finance/invoice-adjustments-panel";
import { createdSchoolKitPayUrl, legacyPaymentRequestStatusLabel } from "@/lib/finance/shareable-payment-link";
import {
  createPaymentPlan,
  deletePaymentPlan,
  getPaymentPlan,
} from "@/lib/finance/payment-plans-api";
import {
  createRefund,
  getPaymentReceiptUrl,
  initPaystackPayment,
  listPayments,
  recordManualPayment,
  reissuePaymentReceipt,
} from "@/lib/finance/payments-api";
import { invoiceDisplayReference, studentDisplayName, studentIdentityNote, studentSecondaryLabel } from "@/lib/finance/invoice-identity";
import { getStudent } from "@/lib/students/students-api";

// Same mapping as /finance/invoices and /finance/debtors.
const STATUS_VARIANTS: Record<InvoiceStatus, BadgeProps["variant"]> = {
  DRAFT: "muted",
  ISSUED: "default",
  PARTIALLY_PAID: "warning",
  PAID: "success",
  OVERDUE: "destructive",
  CANCELLED: "muted",
  REFUNDED: "outline",
};

const PAYMENT_STATUS_VARIANTS: Record<PaymentStatus, BadgeProps["variant"]> = {
  PENDING: "warning",
  SUCCESS: "success",
  FAILED: "destructive",
  REVERSED: "destructive",
};

const PAYABLE: Set<InvoiceStatus> = new Set(["ISSUED", "PARTIALLY_PAID", "OVERDUE"]);
const PLANNABLE: Set<InvoiceStatus> = new Set(["ISSUED", "PARTIALLY_PAID"]);

const METHOD_LABELS: Record<ManualPaymentMethod, string> = {
  CASH: "Cash",
  POS: "POS",
  BANK_TRANSFER: "Bank transfer",
};

const INPUT_CLASSES =
  "h-9 w-full rounded-md border border-input bg-background px-3 text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";

function nowLocalDatetimeValue(): string {
  const d = new Date();
  d.setMinutes(d.getMinutes() - d.getTimezoneOffset());
  return d.toISOString().slice(0, 16);
}

function todayIso(): string {
  return new Date().toISOString().slice(0, 10);
}

// ─── Installment plan form state ──────────────────────────────────────────────

type InstallmentFormRow = { amount: string; dueDate: string };

function buildAutoSplit(count: number, totalDue: number): InstallmentFormRow[] {
  if (count <= 0 || totalDue <= 0) return [];
  const base = Math.floor(totalDue / count);
  const remainder = totalDue - base * count;
  return Array.from({ length: count }, (_, i) => {
    const kobo = i === 0 ? base + remainder : base;
    const date = new Date();
    date.setMonth(date.getMonth() + i + 1);
    return {
      amount: (kobo / 100).toFixed(2),
      dueDate: date.toISOString().slice(0, 10),
    };
  });
}

// ─── Page component ───────────────────────────────────────────────────────────

// Next integrates history.pushState with its router. A native fragment
// navigation creates an entry without that router state, so Back from the
// register can change the URL without restoring the detail screen.
function jumpToInvoiceSection(event: MouseEvent<HTMLAnchorElement>) {
  if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
  const { hash } = event.currentTarget;
  const section = document.getElementById(hash.slice(1));
  if (!section) return;

  event.preventDefault();
  if (window.location.hash !== hash) window.history.pushState(null, "", hash);
  section.scrollIntoView();
  section.focus({ preventScroll: true });
}

export default function InvoiceDetailPage() {
  const router = useRouter();
  const { id } = useParams<{ id: string }>();
  // Cancelling is `@Permissions("invoice.cancel")` on the server. Status alone
  // used to decide whether this page offered the action; it now checks the
  // signed-in user's grant too, via the same shared helper the invoice list
  // uses — this page previously kept its own duplicate status set.
  const { permissions, roles } = useAuth();
  const [replacementBusy, setReplacementBusy] = useState(false);
  const [replacementError, setReplacementError] = useState("");
  const [pdfBusy, setPdfBusy] = useState(false);
  const [pdfError, setPdfError] = useState<string | null>(null);

  const [invoice, setInvoice] = useState<InvoiceDto | null>(null);
  const [student, setStudent] = useState<StudentDetailDto | null>(null);
  // The term list has answered (found or not), so "Term not found" is true.
  const [termsSettled, setTermsSettled] = useState(false);
  const [term, setTerm] = useState<TermDto | null>(null);
  const [payments, setPayments] = useState<PaymentDto[]>([]);
  const [plan, setPlan] = useState<PaymentPlanDto | null | undefined>(undefined); // undefined = loading
  // Canonical instalment links created in THIS session only. Their URLs are
  // returned once at creation and cannot be recovered later, so they live
  // in component state — never in storage — and hiding one means creating
  // a new link to share again.
  const [createdInstallmentLinks, setCreatedInstallmentLinks] = useState<Record<string, PublicPaymentLinkCreatedDto>>({});
  const [installmentLinkPending, setInstallmentLinkPending] = useState<string | null>(null);
  const [installmentLinkError, setInstallmentLinkError] = useState<string | null>(null);
  // Legacy provider payment request for the whole invoice: status and
  // archival only. Its URL is never shown or shared from here.
  const [legacyRequest, setLegacyRequest] = useState<PaymentLinkStateDto | undefined>(undefined);
  const [legacyRequestBusy, setLegacyRequestBusy] = useState(false);
  const [legacyRequestError, setLegacyRequestError] = useState<string | null>(null);
  const [linkCopied, setLinkCopied] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [relatedDataError, setRelatedDataError] = useState<string | null>(null);

  // Cancel — the confirmation, in-flight guard and failure copy all live in
  // <CancelInvoiceDialog>, shared with the invoice list so the destructive
  // action behaves identically wherever it is offered.

  // Refund
  const [refundPaymentId, setRefundPaymentId] = useState<string | null>(null);
  const [refundAmount, setRefundAmount] = useState(0);
  const [refundReason, setRefundReason] = useState("");
  const [refunding, setRefunding] = useState(false);
  const [refundError, setRefundError] = useState<string | null>(null);

  // Paystack init
  const [initiatingPaystack, setInitiatingPaystack] = useState(false);
  const [paystackError, setPaystackError] = useState<string | null>(null);

  // Record payment form
  const [recordInstallmentId, setRecordInstallmentId] = useState("");
  const [recording, setRecording] = useState(false);
  const [recordError, setRecordError] = useState<string | null>(null);
  // Branded receipts (docs/modules/branded-receipts.md D5): the payment just
  // recorded, so its receipt can be opened straight away — kept outside the
  // record form, which disappears once the invoice is fully paid.
  const [lastRecorded, setLastRecorded] = useState<{ id: string; receiptNumber: string | null; amount: number } | null>(null);
  const [receiptError, setReceiptError] = useState<string | null>(null);
  const [reissuingId, setReissuingId] = useState<string | null>(null);
  const [form, setForm] = useState({
    amount: "",
    method: "CASH" as ManualPaymentMethod,
    paidAt: nowLocalDatetimeValue(),
    reference: "",
  });

  // Installment plan form
  const [planCount, setPlanCount] = useState(3);
  const [planName, setPlanName] = useState("Payment plan");
  const [planMode, setPlanMode] = useState<"auto" | "manual">("auto");
  const [planRows, setPlanRows] = useState<InstallmentFormRow[]>([]);
  const [planSubmitting, setPlanSubmitting] = useState(false);
  const [planError, setPlanError] = useState<string | null>(null);
  const [planDeleting, setPlanDeleting] = useState(false);
  const [planDeleteError, setPlanDeleteError] = useState<string | null>(null);

  useEffect(() => {
    if (!id) return;
    setLoading(true);
    setError(null);
    setRelatedDataError(null);
    getInvoice(id)
      .then((inv) => {
        setInvoice(inv);
        Promise.all([
          // No name on the invoice means the student's record is gone: asking
          // for it would only fail, and the page says so in its own words.
          inv.studentName
            ? getStudent(inv.studentId).then(setStudent).catch((e) => {
                logFinanceError("getInvoiceStudent", e);
                setRelatedDataError(financeErrorMessage(e));
              })
            : Promise.resolve(),
          listTerms(inv.academicYearId)
            .then((terms) => {
              const matched = terms.find((t) => t.id === inv.termId);
              if (matched) setTerm(matched);
            })
            .catch((e) => {
              logFinanceError("listInvoiceTerms", e);
              setRelatedDataError(financeErrorMessage(e));
            })
            .finally(() => setTermsSettled(true)),
          listPayments({ invoiceId: inv.id })
            .then((r) => setPayments(r.data))
            .catch((e) => {
              logFinanceError("listInvoicePayments", e);
              setRelatedDataError(financeErrorMessage(e));
            }),
          getPaymentPlan(inv.id)
            .then(setPlan)
            .catch((e) => {
              // A missing plan is a real empty state; a failed request is not.
              if (e instanceof Error && "status" in e && e.status === 404) {
                setPlan(null);
                return;
              }
              logFinanceError("getInvoicePaymentPlan", e);
              setRelatedDataError(financeErrorMessage(e));
            }),
          getLegacyPaymentRequest(inv.id)
            .then(setLegacyRequest)
            .catch((e) => setLegacyRequestError(financeErrorMessage(e))),
        ]).catch((e) => {
          logFinanceError("loadInvoiceRelatedData", e);
          setRelatedDataError(financeErrorMessage(e));
        });
      })
      .catch((e) => {
        logFinanceError("getInvoice", e);
        setError(financeErrorMessage(e));
      })
      .finally(() => setLoading(false));
  }, [id]);

  useEffect(() => {
    if (loading || !id) return;
    const anchor = window.location.hash.slice(1);
    if (anchor !== "payment-history" && anchor !== "record-payment") return;
    document.getElementById(anchor)?.focus();
  }, [id, loading]);

  // When invoice loads and plan mode is auto, seed the plan rows.
  useEffect(() => {
    if (invoice && planMode === "auto") {
      setPlanRows(buildAutoSplit(planCount, invoice.totalDue));
    }
  }, [invoice, planCount, planMode]);

  async function handleCancelled(updated: InvoiceDto) {
    setInvoice(updated);
    await refreshLegacyRequest();
  }

  async function handleRecordPayment(e: React.FormEvent) {
    e.preventDefault();
    if (!invoice) return;
    const amountKobo = Math.round(parseFloat(form.amount) * 100);
    if (!amountKobo || amountKobo <= 0) return;
    setRecording(true);
    setRecordError(null);
    try {
      const recorded = await recordManualPayment({
        invoiceId: invoice.id,
        amount: amountKobo,
        installmentId: recordInstallmentId || undefined,
        method: form.method,
        paidAt: new Date(form.paidAt).toISOString(),
        reference: form.reference || undefined,
      });
      const [updatedInvoice, updatedPayments, updatedPlan] = await Promise.all([
        getInvoice(invoice.id),
        listPayments({ invoiceId: invoice.id }),
        getPaymentPlan(invoice.id).catch(() => null),
      ]);
      setRecordInstallmentId("");
      // Balances changed: drop session-created instalment URLs rather than
      // keep sharing links beside figures they no longer match.
      setCreatedInstallmentLinks({});
      setInvoice(updatedInvoice);
      setPayments(updatedPayments.data);
      setPlan(updatedPlan);
      await refreshLegacyRequest();
      setForm({ amount: "", method: "CASH", paidAt: nowLocalDatetimeValue(), reference: "" });
      setLastRecorded({ id: recorded.id, receiptNumber: recorded.receiptNumber, amount: recorded.amount });
    } catch (e) {
      setRecordError(financeErrorMessage(e));
    } finally {
      setRecording(false);
    }
  }

  async function handlePayViaPaystack() {
    if (!invoice) return;
    const balance = invoice.totalDue - invoice.totalPaid;
    if (balance <= 0) return;
    setInitiatingPaystack(true);
    setPaystackError(null);
    try {
      const { authorizationUrl } = await initPaystackPayment({
        invoiceId: invoice.id,
        amount: balance,
      });
      window.location.href = authorizationUrl;
    } catch (e) {
      setPaystackError(financeErrorMessage(e));
      setInitiatingPaystack(false);
    }
  }

  function openRefundDialog(paymentId: string, amount: number) {
    setRefundPaymentId(paymentId);
    setRefundAmount(amount);
    setRefundReason("");
    setRefundError(null);
  }

  async function handleRefund(e: React.FormEvent) {
    e.preventDefault();
    if (!refundPaymentId) return;
    setRefunding(true);
    setRefundError(null);
    try {
      await createRefund({ paymentId: refundPaymentId, amount: refundAmount, reason: refundReason });
      const [updatedInvoice, updatedPayments, updatedPlan] = await Promise.all([
        getInvoice(invoice!.id),
        listPayments({ invoiceId: invoice!.id }),
        getPaymentPlan(invoice!.id).catch(() => null),
      ]);
      setInvoice(updatedInvoice);
      setPayments(updatedPayments.data);
      setPlan(updatedPlan);
      await refreshLegacyRequest();
      setRefundPaymentId(null);
    } catch (e) {
      setRefundError(financeErrorMessage(e));
    } finally {
      setRefunding(false);
    }
  }

  async function handleOpenReceipt(paymentId: string) {
    setReceiptError(null);
    // Open the tab NOW, inside the click, and point it at the receipt once the
    // signed URL arrives — a window.open after an await is treated as a pop-up
    // and blocked by most browsers.
    const tab = window.open("", "_blank");
    if (tab) tab.opener = null;
    try {
      const { url } = await getPaymentReceiptUrl(paymentId);
      if (tab) tab.location.href = url;
      else window.location.href = url;
    } catch (e) {
      tab?.close();
      setReceiptError(financeErrorMessage(e));
    }
  }

  // A successful payment with no receipt yet (an online payment recorded
  // before receipts covered payment links, or one whose receipt failed):
  // issue it now — no confirmation needed, nothing existing is replaced.
  async function handleIssueReceipt(paymentId: string) {
    setReceiptError(null);
    setReissuingId(paymentId);
    try {
      await reissuePaymentReceipt(paymentId);
      const updatedPayments = await listPayments({ invoiceId: invoice!.id });
      setPayments(updatedPayments.data);
    } catch (e) {
      setReceiptError(financeErrorMessage(e));
    } finally {
      setReissuingId(null);
    }
  }

  async function handleReissueReceipt(paymentId: string, receiptNumber: string | null) {
    const ok = window.confirm(
      `Re-issue receipt ${receiptNumber ?? ""} in the current design?\n\n` +
        "It keeps the same number, date and amount; only the layout and the school's details are refreshed. " +
        "This is recorded in the audit log.",
    );
    if (!ok) return;
    setReceiptError(null);
    setReissuingId(paymentId);
    try {
      await reissuePaymentReceipt(paymentId);
      const updatedPayments = await listPayments({ invoiceId: invoice!.id });
      setPayments(updatedPayments.data);
      // Not opened automatically: after an await, browsers treat a new tab as
      // a pop-up. The refreshed row's "View receipt" is one click away.
    } catch (e) {
      setReceiptError(financeErrorMessage(e));
    } finally {
      setReissuingId(null);
    }
  }

  async function handleCreatePlan(e: React.FormEvent) {
    e.preventDefault();
    if (!invoice) return;
    setPlanSubmitting(true);
    setPlanError(null);
    try {
      const installments = planRows.map((row) => ({
        amount: Math.round(parseFloat(row.amount) * 100),
        dueDate: row.dueDate,
      }));
      const input: CreatePaymentPlanInput = {
        invoiceId: invoice.id,
        name: planName,
        installments,
      };
      const created = await createPaymentPlan(input);
      setPlan(created);
    } catch (e) {
      setPlanError(financeErrorMessage(e));
    } finally {
      setPlanSubmitting(false);
    }
  }

  async function handleDeletePlan() {
    if (!plan) return;
    setPlanDeleting(true);
    setPlanDeleteError(null);
    try {
      await deletePaymentPlan(plan.id);
      setPlan(null);
    } catch (e) {
      setPlanDeleteError(financeErrorMessage(e));
    } finally {
      setPlanDeleting(false);
    }
  }

  // Legacy provider request: refresh/archive only. There is deliberately
  // no create, copy or share action for it — new sharing creates a
  // canonical SchoolKit link (the section above, or per instalment below).
  async function refreshLegacyRequest() {
    if (!invoice) return;
    setLegacyRequestBusy(true);
    setLegacyRequestError(null);
    try {
      setLegacyRequest(await getLegacyPaymentRequest(invoice.id));
    } catch (e) {
      setLegacyRequestError(financeErrorMessage(e));
    } finally {
      setLegacyRequestBusy(false);
    }
  }

  async function handleArchiveLegacyRequest(installmentId?: string) {
    if (!invoice || !window.confirm("Archive this legacy payment request? It will stop accepting payments and cannot be restored.")) return;
    setLegacyRequestBusy(true);
    setLegacyRequestError(null);
    try {
      const state = await archiveLegacyPaymentRequest(invoice.id, installmentId);
      if (!installmentId) setLegacyRequest(state);
    } catch (e) {
      setLegacyRequestError(financeErrorMessage(e));
    } finally {
      setLegacyRequestBusy(false);
    }
  }

  async function createInstallmentLink(installmentId: string) {
    if (!invoice) return;
    setInstallmentLinkError(null);
    setInstallmentLinkPending(installmentId);
    try {
      const created = await createPublicPaymentLink(invoice.id, { installmentId });
      if (!createdSchoolKitPayUrl(created)) {
        throw new Error("The new link was not a SchoolKit payment link, so it has not been shown for sharing.");
      }
      setCreatedInstallmentLinks((previous) => ({ ...previous, [installmentId]: created }));
    } catch (error) {
      setInstallmentLinkError(financeErrorMessage(error));
    } finally {
      setInstallmentLinkPending(null);
    }
  }

  async function revokeCreatedInstallmentLink(installmentId: string) {
    const created = createdInstallmentLinks[installmentId];
    if (!created) return;
    setInstallmentLinkError(null);
    setInstallmentLinkPending(installmentId);
    try {
      await revokePublicPaymentLink(created.id);
      setCreatedInstallmentLinks((previous) => {
        const next = { ...previous };
        delete next[installmentId];
        return next;
      });
    } catch (error) {
      setInstallmentLinkError(financeErrorMessage(error));
    } finally {
      setInstallmentLinkPending(null);
    }
  }

  // Explicit bulk creation: one NEW canonical link per unpaid instalment.
  // Each URL exists only in this session's state, so the plan share below
  // can quote them now and never reconstruct them later.
  async function preparePlanLinks() {
    if (!invoice || !plan) return;
    setInstallmentLinkPending("all");
    setInstallmentLinkError(null);
    try {
      const links: Record<string, PublicPaymentLinkCreatedDto> = {};
      for (const item of plan.installments.filter((entry) => !entry.paid)) {
        const created = await createPublicPaymentLink(invoice.id, { installmentId: item.id });
        if (!createdSchoolKitPayUrl(created)) {
          throw new Error("A new link was not a SchoolKit payment link, so the plan has not been prepared for sharing.");
        }
        links[item.id] = created;
      }
      setCreatedInstallmentLinks(links);
    } catch (error) {
      setInstallmentLinkError(financeErrorMessage(error));
    } finally {
      setInstallmentLinkPending(null);
    }
  }

  function planShareText() {
    if (!plan) return "";
    return [
      plan.name,
      ...plan.installments.map((entry, index) => {
        const created = createdInstallmentLinks[entry.id];
        return [
          "Instalment " + (index + 1), entry.dueDate, formatKobo(entry.amount),
          entry.paid ? "Paid" : formatKobo(entry.outstanding ?? entry.amount) + " outstanding",
          !entry.paid && created ? createdSchoolKitPayUrl(created) : null,
        ].filter(Boolean).join(" · ");
      }),
      "Each SchoolKit link opens that instalment's payment page. Sign into your SchoolKit parent portal to view the invoice.",
    ].join("\n");
  }

  async function handleCopyText(text: string) {
    await navigator.clipboard.writeText(text);
    setLinkCopied(true);
    window.setTimeout(() => setLinkCopied(false), 2000);
  }

  function handlePlanRowChange(index: number, field: "amount" | "dueDate", value: string) {
    setPlanRows((rows) => rows.map((r, i) => (i === index ? { ...r, [field]: value } : r)));
  }

  if (loading) {
    return <div className="p-6 text-muted-foreground">Loading…</div>;
  }

  if (error || !invoice) {
    return (
      <div className="p-6">
        <InlineAlert title="Could not load invoice" action={{ label: "Retry", onClick: () => window.location.reload() }}>
          {error ?? "Invoice not found."}
        </InlineAlert>
      </div>
    );
  }

  // Never the raw student or term id (F-04): the invoice carries the
  // student's name and admission number itself, resolved by the API.
  const secondary = studentSecondaryLabel(invoice);
  const studentName = student ? `${student.firstName} ${student.lastName}` : studentDisplayName(invoice);
  const studentIdentifier = student?.admissionNumber || secondary;
  const identityNote = studentIdentityNote(invoice);

  const termLabel = term ? term.name : termsSettled ? "Term not found" : "Loading…";

  const grandTotal = invoice.items.reduce((s, item) => s + item.netAmount, 0);

  // A plan can only be deleted before any payment is recorded.
  const hasSuccessPayment = payments.some((p) => p.status === "SUCCESS");

  return (
    <div className="finance-invoice-page mx-auto max-w-6xl min-w-0 space-y-5 px-0 py-2 sm:space-y-6 sm:px-2">
      {/* Header */}
      <div className="finance-page-heading space-y-3">
        <Link href="/finance/invoices" className="inline-flex min-h-10 items-center text-sm font-medium text-primary hover:underline print:hidden">
          ← Back to invoices
        </Link>
        <div className="flex min-w-0 flex-wrap items-start justify-between gap-3">
          <div className="min-w-0 [overflow-wrap:anywhere]">
            <h1 className="font-serif text-2xl font-medium tracking-tight text-foreground">
              {studentName}
            </h1>
            <h2 className="mt-1 text-sm font-semibold">{invoice.kind === "SUPPLEMENTARY" ? "Supplementary invoice" : invoice.kind === "HISTORY" ? "Cancelled history invoice" : "Term invoice"}</h2>
            <p className="mt-0.5 text-sm text-muted-foreground">{termLabel} · {invoiceDisplayReference(invoice)}</p>
            {invoice.kind === "SUPPLEMENTARY" && (
              <p className="mt-1 text-sm text-muted-foreground">
                For charges raised after this term&apos;s invoice was issued.
              </p>
            )}
          </div>
          <Badge variant={STATUS_VARIANTS[invoice.status]} className="px-3 py-1 text-sm">
            {invoice.archivedAt ? "Archived" : invoiceStatusLabel[invoice.status]}
          </Badge>
          {invoice.hasApprovedAdjustment ? <Badge variant="secondary" className="px-3 py-1 text-sm">Adjusted</Badge> : null}
          {invoice.hasPendingAdjustment ? <Badge variant="outline" className="px-3 py-1 text-sm">Adjustment pending</Badge> : null}
        </div>
      </div>

      <dl className="finance-summary-grid grid grid-cols-2 gap-2 text-sm min-[480px]:grid-cols-3 sm:gap-3">
        <div>
          <dt className="text-muted-foreground">{invoice.status === "CANCELLED" ? "Original total due" : "Total due"}</dt>
          <dd className="font-mono text-lg font-semibold tabular-nums">{formatKobo(invoice.totalDue)}</dd>
        </div>
        <div>
          <dt className="text-muted-foreground">Paid</dt>
          <dd className="font-mono text-lg font-semibold tabular-nums text-emerald-700 dark:text-emerald-400">
            {formatKobo(invoice.totalPaid)}
          </dd>
        </div>
        {invoice.status !== "CANCELLED" && invoice.totalPaid > invoice.totalDue ? (
          <div className="finance-balance-card col-span-2 min-[480px]:col-span-1">
            <dt className="text-muted-foreground">Overpaid</dt>
            <dd className="font-mono text-lg font-semibold tabular-nums text-amber-700 dark:text-amber-400">
              {formatKobo(invoice.totalPaid - invoice.totalDue)}
            </dd>
          </div>
        ) : (
          <div className="finance-balance-card col-span-2 min-[480px]:col-span-1">
            <dt className="text-muted-foreground">{PAYABLE.has(invoice.status) || invoice.status === "PAID" ? "Outstanding balance" : "Payable balance"}</dt>
            <dd className="font-mono text-lg font-semibold tabular-nums">
              <strong data-finance-balance={invoice.status === "OVERDUE" ? "overdue" : invoice.status === "PAID" ? "paid" : PAYABLE.has(invoice.status) && invoice.totalDue > invoice.totalPaid ? "outstanding" : undefined}>{formatKobo(invoicePayableBalance(invoice))}</strong>
            </dd>
          </div>
        )}
      </dl>

      <nav aria-label="Invoice actions" className="invoice-actions flex flex-wrap gap-2 print:hidden">
        {hasPermission(permissions, "invoice.read") && <Button variant="outline" size="sm" disabled={pdfBusy}
          onClick={() => {
            setPdfBusy(true);
            setPdfError(null);
            downloadInvoicePdf(invoice.id)
              .catch((e) => { logFinanceError("downloadInvoicePdf", e); setPdfError(financeErrorMessage(e)); })
              .finally(() => setPdfBusy(false));
          }}>
          {pdfBusy ? "Preparing…" : "Download PDF"}
        </Button>}
        {hasPermission(permissions, "payment.read") && <Button variant="outline" size="sm" asChild>
          <Link href="#payment-history">Payment history</Link>
        </Button>}
        {hasPermission(permissions, "payment.record") && PAYABLE.has(invoice.status) && <Button size="sm" asChild>
          <Link href="#record-payment">Record this payment</Link>
        </Button>}
      </nav>

      <InvoiceAdjustmentsPanel invoice={invoice} permissions={permissions} onChanged={async () => { setInvoice(await getInvoice(invoice.id)); }} />
      {pdfError && <p role="alert" className="text-sm text-destructive print:hidden">{pdfError}</p>}

      {relatedDataError && (
        <InlineAlert title="Some invoice details could not be loaded">
          {relatedDataError} Information already shown has not been changed.
        </InlineAlert>
      )}
      {roles.some((role) => ["owner", "admin", "bursar"].includes(role.key)) && hasPermission(permissions, "payment.read") &&
        <InvoicePendingTransfers invoiceId={invoice.id} />}

      {invoice.status === "CANCELLED" && (
        <InlineAlert title="Cancelled / Void — Do not pay">
          The original invoice figures are kept for reference. No payment is due on this invoice.
        </InlineAlert>
      )}

      <nav aria-label="Invoice sections" className="invoice-section-nav flex flex-wrap gap-x-5 gap-y-1 border-b print:hidden">
        <a href="#invoice-statement" onClick={jumpToInvoiceSection}>Statement</a>
        <a href="#payment-history" onClick={jumpToInvoiceSection}>Payments</a>
        <a href="#invoice-installments" onClick={jumpToInvoiceSection}>Installment plan</a>
        <a href="#invoice-administration" onClick={jumpToInvoiceSection}>Administration</a>
      </nav>

      <section id="invoice-statement" tabIndex={-1} aria-labelledby="invoice-statement-heading" className="invoice-section space-y-4">
        <h2 id="invoice-statement-heading" className="text-lg font-semibold">Statement</h2>
      {/* Snapshot banner */}
      {invoice.issuedAt && (
        <div className="rounded-md border border-amber-200 bg-amber-50 px-4 py-2 text-sm text-amber-700 dark:border-amber-900 dark:bg-amber-950 dark:text-amber-300">
          Snapshot frozen as of {new Date(invoice.issuedAt).toLocaleString("en-NG")}.
          Fee catalog changes after this date do not affect this invoice.
        </div>
      )}

      {/* Meta */}
      <dl className="finance-meta-grid grid grid-cols-1 gap-3 text-sm sm:grid-cols-2 sm:gap-x-8">
        <div>
          <dt className="text-muted-foreground">Student</dt>
          <dd>{studentName}{studentIdentifier && ` (${studentIdentifier})`}</dd>
          {identityNote && <dd className="text-xs text-muted-foreground">{identityNote}</dd>}
        </div>
        <div>
          <dt className="text-muted-foreground">Term</dt>
          <dd>{termLabel}</dd>
        </div>
        <div>
          <dt className="text-muted-foreground">Due date</dt>
          <dd>{invoice.dueDate ?? "Not set"}</dd>
        </div>
        <div>
          <dt className="text-muted-foreground">Issued by</dt>
          <dd>
            {invoice.issuedByName ??
              (invoice.issuedBy ? "Former or unavailable staff member" : "—")}
          </dd>
        </div>
      </dl>

      {/* Line items */}
      <div className="rounded-lg border">
        <Table stackOnMobile>
          <TableHeader>
            <TableRow>
              <TableHead>Category</TableHead>
              <TableHead>Fee</TableHead>
              <TableHead className="text-right">Amount</TableHead>
              <TableHead className="text-right">Discount</TableHead>
              <TableHead className="text-right">Net</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {invoice.items.map((item, index) => {
              const displayDiscount = item.amount - item.netAmount;
              return (
                <TableRow key={item.feeItemId ?? item.chargeId ?? index}>
                  <TableCell className="text-muted-foreground">{item.categoryName}</TableCell>
                  <TableCell>{item.feeName}</TableCell>
                  <TableCell className="text-right font-mono tabular-nums">{formatKobo(item.amount)}</TableCell>
                  <TableCell className="text-right font-mono tabular-nums text-destructive">
                    {displayDiscount > 0 ? (
                      <span
                        title={item.discountsApplied
                          .map((d) => `${d.ruleName}: −${formatKobo(d.discountAmount)}`)
                          .join("\n")}
                      >
                        −{formatKobo(displayDiscount)}
                      </span>
                    ) : (
                      "—"
                    )}
                  </TableCell>
                  <TableCell className="text-right font-mono tabular-nums font-medium">
                    {formatKobo(item.netAmount)}
                  </TableCell>
                </TableRow>
              );
            })}
          </TableBody>
          <tfoot className="border-t bg-muted/40 font-semibold">
            <tr>
              <td colSpan={2} className="p-4">Totals</td>
              <td className="p-4 text-right font-mono tabular-nums">{formatKobo(invoice.totalAmount)}</td>
              <td className="p-4 text-right font-mono tabular-nums text-destructive">
                {invoice.totalDiscount > 0 ? `−${formatKobo(invoice.totalDiscount)}` : "—"}
              </td>
              <td className="p-4 text-right font-mono tabular-nums">{formatKobo(grandTotal)}</td>
            </tr>
          </tfoot>
        </Table>
      </div>

      {/* Payment summary */}


      {/* Two online payments can both land on one invoice (docs/deferred.md,
          "Double-PENDING overpayment"); the API records both, because the
          money really arrived, and the bursar returns the extra. */}
      {invoice.totalPaid > invoice.totalDue && (
        <p className="rounded-md bg-amber-50 px-3 py-2 text-sm text-amber-900 dark:bg-amber-950/40 dark:text-amber-200">
          This invoice has received more than it owes, usually because two online payments were made for it. Refund the
          extra payment from the list below.
        </p>
      )}

      {/* Discount rule breakdown (if any discounts) */}
      {invoice.items.some((item) => item.discountsApplied.length > 0) && (
        <details className="text-sm">
          <summary className="cursor-pointer text-muted-foreground hover:text-foreground">
            Discount breakdown
          </summary>
          <div className="mt-2 space-y-1 pl-4">
            {invoice.items.flatMap((item) =>
              item.discountsApplied.map((d) => (
                <div key={`${item.feeItemId ?? item.chargeId}-${d.ruleId}`} className="flex justify-between gap-4 text-muted-foreground">
                  <span>{d.ruleName} → {item.feeName}</span>
                  <span className="font-mono tabular-nums text-destructive">−{formatKobo(d.discountAmount)}</span>
                </div>
              )),
            )}
          </div>
        </details>
      )}

      </section>

      {/* Canonical SchoolKit payment links — the default (and only) new
          sharing path. Never reads or pre-fills guardian contact data. */}
      {roles.some((role) => ["owner", "admin", "bursar"].includes(role.key)) && hasPermission(permissions, "payment.read") &&
        <PublicPaymentLinks key={invoice.id} invoiceId={invoice.id} installments={plan?.installments ?? []}
          payable={["ISSUED", "PARTIALLY_PAID", "OVERDUE"].includes(invoice.status) && invoice.totalDue > invoice.totalPaid}
          canWrite={hasPermission(permissions, "payment.record")} />}

      {/* Legacy provider payment request: retained for managing requests
          issued before Checkout 2.0, clearly labelled and never the
          default share. No URL is shown, copied or shared from here. */}
      {PAYABLE.has(invoice.status) && roles.some((role) => ["owner", "admin", "bursar"].includes(role.key)) && hasPermission(permissions, "payment.read") && (
        <details className="space-y-3 rounded-lg border p-4">
          <summary className="cursor-pointer text-sm font-semibold text-foreground">
            <Link2 className="mr-2 inline h-4 w-4" /> Legacy payment request (provider-hosted)
          </summary>
          <div className="space-y-3 pt-3">
            <p className="text-sm text-muted-foreground">
              {legacyRequest === undefined && !legacyRequestError
                ? "Loading legacy payment-request status…"
                : legacyPaymentRequestStatusLabel(legacyRequest)}
            </p>
            {legacyRequest?.state === "LIVE" && (
              <p className="text-xs text-muted-foreground">
                {legacyRequest.expiresAt
                  ? "Legacy request expiry: " + new Date(legacyRequest.expiresAt).toLocaleString("en-NG", { timeZone: "Africa/Lagos" }) + " (Lagos time)."
                  : "No expiry is recorded for the legacy request."}
              </p>
            )}
            <div className="flex flex-wrap gap-2">
              <Button variant="ghost" size="sm" onClick={() => void refreshLegacyRequest()} disabled={legacyRequestBusy}>
                <RefreshCw className={`mr-2 h-4 w-4 ${legacyRequestBusy ? "animate-spin" : ""}`} />
                Refresh legacy status
              </Button>
              {legacyRequest?.state === "LIVE" && hasPermission(permissions, "payment.record") && (
                <Button variant="outline" size="sm" onClick={() => void handleArchiveLegacyRequest()} disabled={legacyRequestBusy}>
                  <Archive className="mr-2 h-4 w-4" /> {legacyRequestBusy ? "Archiving…" : "Archive legacy request"}
                </Button>
              )}
            </div>
            {legacyRequestError && <p role="alert" className="text-sm text-destructive">{legacyRequestError}</p>}
          </div>
        </details>
      )}

      {/* Payment history */}
      <div id="payment-history" tabIndex={-1} className="invoice-section">
        <h2 className="mb-3 text-lg font-semibold text-foreground">Payments</h2>
        {lastRecorded && (
          <div className="mb-3 flex flex-wrap items-center justify-between gap-3 rounded-lg border border-primary/40 bg-primary/5 p-3">
            <p className="text-sm">
              Payment recorded.{" "}
              {lastRecorded.receiptNumber ? (
                <>Receipt <span className="font-mono font-medium">{lastRecorded.receiptNumber}</span> is ready.</>
              ) : (
                "Its receipt is ready."
              )}
            </p>
            <div className="invoice-actions flex flex-wrap items-start gap-2">
              {/* View / print / share while the parent is still here (#634). */}
              <ReceiptActions
                paymentId={lastRecorded.id}
                receiptNumber={lastRecorded.receiptNumber}
                studentName={studentName}
                amountLabel={formatKobo(lastRecorded.amount)}
                size="sm"
              />
              <Button size="sm" variant="ghost" onClick={() => setLastRecorded(null)}>
                Dismiss
              </Button>
            </div>
          </div>
        )}
        {receiptError && <p className="mb-3 text-sm text-destructive">{receiptError}</p>}
        {payments.length === 0 ? (
          <p className="text-sm text-muted-foreground">No payments recorded.</p>
        ) : (
          <div className="rounded-lg border">
            <Table stackOnMobile>
              <TableHeader>
                <TableRow>
                  <TableHead>Date</TableHead>
                  <TableHead>Method</TableHead>
                  <TableHead>Reference</TableHead>
                  <TableHead className="text-right">Amount</TableHead>
                  <TableHead>Status</TableHead>
                  <TableHead className="text-right">Receipt</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {payments.map((p) => (
                  <TableRow key={p.id} className={p.status === "REVERSED" ? "opacity-50" : undefined}>
                    <TableCell className="text-muted-foreground">
                      {p.paidAt ? new Date(p.paidAt).toLocaleString("en-NG", { dateStyle: "medium", timeStyle: "short" }) : "—"}
                    </TableCell>
                    <TableCell>
                      {METHOD_LABELS[p.method as ManualPaymentMethod] ?? p.method}
                      {p.installmentId && plan && (
                        <span className="block text-xs text-muted-foreground">
                          Instalment {plan.installments.findIndex((item) => item.id === p.installmentId) + 1}
                        </span>
                      )}
                    </TableCell>
                    <TableCell className="font-mono text-xs text-muted-foreground">{p.reference ?? "—"}</TableCell>
                    <TableCell
                      className={`text-right font-mono tabular-nums font-medium ${p.status === "REVERSED" ? "text-muted-foreground line-through" : ""}`}
                    >
                      {formatKobo(p.amount)}
                      {p.unappliedKobo !== undefined && p.unappliedKobo > 0 && <div className="mt-1 space-y-1 text-xs font-normal text-muted-foreground"><p>Applied: {formatKobo(p.allocatedKobo ?? 0)}</p><p className="text-amber-700 dark:text-amber-300">Unapplied: {formatKobo(p.unappliedKobo)}</p></div>}
                    </TableCell>
                    <TableCell>
                      <Badge variant={PAYMENT_STATUS_VARIANTS[p.status]}>
                        {paymentStatusLabel[p.status]}
                      </Badge>
                    </TableCell>
                    <TableCell className="text-right">
                      <div className="flex items-center justify-end gap-3">
                        {/* The receipt is the main action on a paid row — a real
                            button, with its number beside it (2026-09-22). */}
                        {p.allocatedKobo === 0 ? <span className="text-xs text-muted-foreground">No invoice receipt — funds unapplied</span> : p.receiptUrl ? (
                          <div className="flex flex-col items-end gap-0.5">
                            <Button size="sm" onClick={() => handleOpenReceipt(p.id)}>
                              <Receipt className="mr-1.5 h-4 w-4" />
                              View receipt
                            </Button>
                            {p.receiptNumber && (
                              <span className="font-mono text-[11px] text-muted-foreground">{p.receiptNumber}</span>
                            )}
                          </div>
                        ) : p.status === "SUCCESS" ? (
                          <Button
                            size="sm"
                            variant="outline"
                            disabled={reissuingId === p.id}
                            onClick={() => handleIssueReceipt(p.id)}
                          >
                            <Receipt className="mr-1.5 h-4 w-4" />
                            {reissuingId === p.id ? "Issuing…" : "Issue receipt"}
                          </Button>
                        ) : null}
                        {p.status === "SUCCESS" && p.allocatedKobo !== 0 && p.receiptUrl && (
                          <button
                            onClick={() => handleReissueReceipt(p.id, p.receiptNumber)}
                            disabled={reissuingId === p.id}
                            className="text-xs text-muted-foreground hover:underline disabled:opacity-50"
                          >
                            {reissuingId === p.id ? "Re-issuing…" : "Re-issue"}
                          </button>
                        )}
                        {p.status === "SUCCESS" && !(p.unappliedKobo !== undefined && p.unappliedKobo > 0) && (
                          <button
                            onClick={() => openRefundDialog(p.id, p.amount)}
                            className="text-xs text-destructive hover:underline"
                          >
                            Reverse
                          </button>
                        )}
                      </div>
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
        )}
      </div>

      {/* Installment plan */}
      <div id="invoice-installments" tabIndex={-1} className="invoice-section">
        <h2 className="mb-3 text-base font-semibold text-foreground">Installment plan</h2>

        {/* Plan exists — show table */}
        {plan ? (
          <div className="space-y-3">
            <p className="text-sm text-muted-foreground">{plan.name}</p>
            {PAYABLE.has(invoice.status) && <div className="mb-3 flex flex-wrap gap-2">
              {hasPermission(permissions, "payment.record") && plan.installments.some((entry) => !entry.paid) && (
                <Button size="sm" variant="outline" disabled={installmentLinkPending !== null} onClick={() => void preparePlanLinks()}>
                  {installmentLinkPending === "all" ? "Creating links…" : "Create SchoolKit links for unpaid instalments"}
                </Button>
              )}
              <Button size="sm" variant="outline" onClick={() => void handleCopyText(planShareText())}>
                <Copy className="mr-2 h-4 w-4" /> {linkCopied ? "Copied" : "Copy plan"}
              </Button>
              <Button asChild size="sm" variant="outline">
                <a href={"mailto:?subject=" + encodeURIComponent(plan.name) + "&body=" + encodeURIComponent(planShareText())}>Email plan</a>
              </Button>
              <Button asChild size="sm" variant="outline">
                <a href={buildNoRecipientWhatsAppUrl(planShareText())} target="_blank" rel="noreferrer">Share plan on WhatsApp</a>
              </Button>
            </div>}
            <div className="rounded-lg border">
              <Table stackOnMobile>
                <TableHeader>
                  <TableRow>
                    <TableHead>Instalment</TableHead>
                    <TableHead>Due date</TableHead>
                    <TableHead className="text-right">Amount</TableHead>
                    <TableHead className="text-right">Paid</TableHead>
                    <TableHead className="text-right">Payable balance</TableHead>
                    <TableHead className="text-center">Status</TableHead>
                    <TableHead>Payment link</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {plan.installments.map((inst, index) => {
                    const created = createdInstallmentLinks[inst.id];
                    const createdUrl = created ? createdSchoolKitPayUrl(created) : null;
                    return (
                    <TableRow key={inst.id}>
                      <TableCell>{index + 1}</TableCell>
                      <TableCell className={PAYABLE.has(invoice.status) && inst.isOverdue ? "font-medium text-destructive" : "text-muted-foreground"}>
                        {inst.dueDate}
                        {PAYABLE.has(invoice.status) && inst.isOverdue && (
                          <Badge variant="destructive" className="ml-2">Overdue</Badge>
                        )}
                      </TableCell>
                      <TableCell className="text-right font-mono tabular-nums">{formatKobo(inst.amount)}</TableCell>
                      <TableCell className="text-right">{inst.amountPaid === undefined ? "—" : formatKobo(inst.amountPaid)}</TableCell>
                      <TableCell className="text-right">{!PAYABLE.has(invoice.status) ? formatKobo(0) : inst.outstanding === undefined ? "—" : formatKobo(inst.outstanding)}</TableCell>
                      <TableCell className="text-center">
                        {inst.paid ? (
                          <Badge variant="success">✓ Paid</Badge>
                        ) : (
                          <Badge variant="muted">{PAYABLE.has(invoice.status) ? "Pending" : "Closed"}</Badge>
                        )}
                      </TableCell>
                      <TableCell>
                        {!inst.paid && PAYABLE.has(invoice.status) && hasPermission(permissions, "payment.record") && (
                          <div className="grid gap-2">
                            {created && createdUrl ? (
                              <>
                                <input
                                  aria-label={`New SchoolKit payment link for instalment ${index + 1}`}
                                  readOnly
                                  value={createdUrl}
                                  onFocus={(event) => event.currentTarget.select()}
                                  className={`${INPUT_CLASSES} font-mono text-xs`}
                                />
                                <p className="text-xs text-muted-foreground">
                                  Shown only now · expires {new Date(created.expiresAt).toLocaleString("en-NG", { timeZone: "Africa/Lagos" })} (Lagos time)
                                </p>
                                <div className="flex flex-wrap gap-2">
                                  <Button size="sm" variant="outline" onClick={() => void handleCopyText(createdUrl)}>Copy</Button>
                                  <Button asChild size="sm" variant="outline">
                                    <a href={"mailto:?subject=School%20fee%20instalment&body=" + encodeURIComponent(createdUrl)}>Email</a>
                                  </Button>
                                  <Button asChild size="sm" variant="outline">
                                    <a href={buildNoRecipientWhatsAppUrl(createdUrl)} target="_blank" rel="noreferrer">
                                      <MessageCircle className="mr-2 h-4 w-4" /> WhatsApp
                                    </a>
                                  </Button>
                                  <Button size="sm" variant="outline" disabled={installmentLinkPending !== null}
                                    onClick={() => void createInstallmentLink(inst.id)}>Create a new link</Button>
                                  <Button size="sm" variant="ghost" disabled={installmentLinkPending !== null}
                                    onClick={() => void revokeCreatedInstallmentLink(inst.id)}>Revoke</Button>
                                  <Button size="sm" variant="ghost" disabled={legacyRequestBusy}
                                    onClick={() => void handleArchiveLegacyRequest(inst.id)}>Archive legacy request</Button>
                                </div>
                              </>
                            ) : (
                              <div className="flex flex-wrap gap-2">
                                <Button size="sm" variant="outline" disabled={installmentLinkPending !== null}
                                  onClick={() => void createInstallmentLink(inst.id)}>
                                  {installmentLinkPending === inst.id ? "Creating…" : "Create SchoolKit link"}
                                </Button>
                                <Button size="sm" variant="ghost" disabled={legacyRequestBusy}
                                  onClick={() => void handleArchiveLegacyRequest(inst.id)}>Archive legacy request</Button>
                              </div>
                            )}
                          </div>
                        )}
                      </TableCell>
                    </TableRow>
                    );
                  })}
                </TableBody>
              </Table>
            </div>
            {installmentLinkError && <p role="alert" className="text-sm text-destructive">{installmentLinkError}</p>}
            {!hasSuccessPayment && (
              <div className="flex items-center gap-3">
                <Button variant="destructive" size="sm" disabled={planDeleting} onClick={handleDeletePlan}>
                  {planDeleting ? "Deleting…" : "Delete plan"}
                </Button>
                {planDeleteError && <p className="text-sm text-destructive">{planDeleteError}</p>}
              </div>
            )}
          </div>
        ) : plan === null && PLANNABLE.has(invoice.status) ? (
          /* No plan yet, invoice is plannable — show setup form */
          <form onSubmit={handleCreatePlan} className="finance-plan-form space-y-5 rounded-2xl border bg-card p-4 shadow-sm sm:p-5">
            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
              <div>
                <label htmlFor="inv-plan-name" className="mb-1 block text-sm text-muted-foreground">Plan name</label>
                <input id="inv-plan-name"
                  type="text"
                  required
                  value={planName}
                  onChange={(e) => setPlanName(e.target.value)}
                  className={INPUT_CLASSES}
                />
              </div>
              <div>
                <label htmlFor="inv-number-of-installments" className="mb-1 block text-sm text-muted-foreground">Number of installments</label>
                <input id="inv-number-of-installments"
                  type="number"
                  min={1}
                  max={24}
                  required
                  value={planCount}
                  onChange={(e) => {
                    const n = parseInt(e.target.value, 10);
                    if (n > 0) {
                      setPlanCount(n);
                      if (planMode === "auto") {
                        setPlanRows(buildAutoSplit(n, invoice.totalDue));
                      } else {
                        setPlanRows((rows) => {
                          if (n > rows.length) {
                            return [
                              ...rows,
                              ...Array.from({ length: n - rows.length }, () => ({
                                amount: "",
                                dueDate: "",
                              })),
                            ];
                          }
                          return rows.slice(0, n);
                        });
                      }
                    }
                  }}
                  className={INPUT_CLASSES}
                />
              </div>
            </div>

            <div className="grid w-full grid-cols-2 rounded-xl border bg-muted/40 p-1" role="group" aria-label="Installment amount mode">
              <Button
                type="button"
                size="sm"
                aria-pressed={planMode === "auto"}
                variant={planMode === "auto" ? "default" : "ghost"}
                className="min-w-0 whitespace-normal rounded-lg px-2 text-center sm:px-3"
                onClick={() => {
                  setPlanMode("auto");
                  setPlanRows(buildAutoSplit(planCount, invoice.totalDue));
                }}
              >
                Split equally
              </Button>
              <Button
                type="button"
                size="sm"
                aria-pressed={planMode === "manual"}
                variant={planMode === "manual" ? "default" : "ghost"}
                className="min-w-0 whitespace-normal rounded-lg px-2 text-center sm:px-3"
                onClick={() => {
                  setPlanMode("manual");
                  if (planRows.length !== planCount) {
                    setPlanRows(Array.from({ length: planCount }, () => ({ amount: "", dueDate: "" })));
                  }
                }}
              >
                Custom amounts
              </Button>
            </div>

            {/* Installment rows */}
            <div className="space-y-2">
              {planRows.map((row, i) => (
                <div key={i} className="finance-installment-row grid grid-cols-[auto_minmax(0,1fr)] gap-3 rounded-xl border bg-background/80 p-3 sm:grid-cols-[auto_minmax(0,1fr)_minmax(0,1fr)] sm:items-end">
                  <span className="flex h-7 w-7 items-center justify-center rounded-full bg-primary/10 text-sm font-semibold text-primary sm:mb-1">{i + 1}</span>
                  <div>
                    <label htmlFor={`inv-plan-amount-naira-${i}`} className="mb-0.5 block text-xs text-muted-foreground">Amount (₦)</label>
                    <input id={`inv-plan-amount-naira-${i}`}
                      type="number"
                      step="0.01"
                      min="0.01"
                      required
                      readOnly={planMode === "auto"}
                      value={row.amount}
                      onChange={(e) => handlePlanRowChange(i, "amount", e.target.value)}
                      className={`${INPUT_CLASSES} ${planMode === "auto" ? "bg-muted text-muted-foreground" : ""}`}
                    />
                  </div>
                  <div>
                    <label htmlFor={`inv-due-date-${i}`} className="mb-0.5 block text-xs text-muted-foreground">Due date</label>
                    <input id={`inv-due-date-${i}`}
                      type="date"
                      required
                      min={todayIso()}
                      value={row.dueDate}
                      onChange={(e) => handlePlanRowChange(i, "dueDate", e.target.value)}
                      className={INPUT_CLASSES}
                    />
                  </div>
                </div>
              ))}
            </div>

            {planError && <p className="text-sm text-destructive">{planError}</p>}
            <Button type="submit" disabled={planSubmitting} className="w-full sm:w-auto">
              {planSubmitting ? "Creating plan…" : "Set up payment plan"}
            </Button>
          </form>
        ) : plan === null ? (
          <p className="text-sm text-muted-foreground">
            No installment plan. Plans can only be created on issued or partially-paid invoices.
          </p>
        ) : (
          /* plan === undefined = still loading */
          <p className="text-sm text-muted-foreground">Loading…</p>
        )}
      </div>

      <section id="invoice-administration" tabIndex={-1} aria-labelledby="invoice-administration-heading" className="invoice-section invoice-actions space-y-4 print:hidden">
        <h2 id="invoice-administration-heading" className="text-lg font-semibold">Administration</h2>
      {invoice.canRegenerate && hasPermission(permissions, "invoice.issue") && (
        <div className="flex flex-wrap items-center gap-3">
          <Button type="button" variant="outline" disabled={replacementBusy} onClick={async () => {
            setReplacementBusy(true);
            setReplacementError("");
            try {
              const preview = await previewRegenerateCancelledInvoice(invoice.id);
              if (preview.eligibility === "INELIGIBLE") {
                setReplacementError(`Replacement is not eligible: ${preview.blockers.join(", ")}.`);
                return;
              }
              let input = {};
              if (preview.requiresHistoricalConfirmation) {
                const reason = window.prompt(
                  `This student has no current enrolment (${preview.derivedBasis}). ` +
                  `Proposed total differs by ${preview.totalDueDelta ?? 0} kobo from the cancelled invoice. ` +
                  "Enter the reason for issuing this historical replacement:");
                if (!reason || reason.trim().length < 5) return;
                if (!window.confirm("Issue this historical replacement as a new payable obligation? The cancelled invoice will be kept as history.")) return;
                input = { reason: reason.trim(), confirm: true as const, historicalBasis: preview.derivedBasis ?? undefined };
              } else if (!window.confirm("Issue a replacement for this student using current fees, discounts and charges? The cancelled invoice will be kept.")) return;
              const replacement = await regenerateCancelledInvoice(invoice.id, input);
              // The response is nested (PR #605 phase 2): the replacement
              // invoice, what rode onto it, and whether the cancelled invoice
              // had an instalment plan (staff must offer a fresh plan — plans
              // are never copied). The prompt lives on the replacement page.
              router.push(`/finance/invoices/${replacement.invoice.id}${replacement.previousPlan.hadPlan ? "?planPrompt=1" : ""}`);
            } catch (error) {
              setReplacementError(financeErrorMessage(error));
            } finally {
              setReplacementBusy(false);
            }
          }}>{replacementBusy ? "Generating…" : "Generate replacement invoice"}</Button>
          {replacementError && <p role="alert" className="text-sm text-destructive">{replacementError}</p>}
        </div>
      )}
      {(invoice.replacesInvoiceId || invoice.replacementInvoiceId) && (
        <nav aria-label="Related invoices" className="flex flex-wrap gap-3 text-sm">
          {invoice.replacesInvoiceId && <Link className="underline" href={`/finance/invoices/${invoice.replacesInvoiceId}`}>View original cancelled invoice</Link>}
          {invoice.replacementInvoiceId && <Link className="underline" href={`/finance/invoices/${invoice.replacementInvoiceId}`}>View replacement invoice</Link>}
        </nav>
      )}
      {hasPermission(permissions, "payment.record") && PAYABLE.has(invoice.status) && (
        <div id="record-payment" tabIndex={-1} className="scroll-mt-24 space-y-4 rounded-2xl border bg-card p-4 shadow-sm sm:p-5">
          <h2 className="text-base font-semibold text-foreground">Record payment</h2>
          <form onSubmit={handleRecordPayment} className="space-y-3">
            {plan && (
              <label className="block text-sm text-muted-foreground">
                Apply to
                <select className={INPUT_CLASSES} value={recordInstallmentId} onChange={(event) => setRecordInstallmentId(event.target.value)}>
                  <option value="">Invoice balance (earliest unpaid instalments)</option>
                  {plan.installments.map((entry, index) => !entry.paid && (
                    <option key={entry.id} value={entry.id}>Instalment {index + 1} · {formatKobo(entry.outstanding ?? entry.amount)} outstanding</option>
                  ))}
                </select>
              </label>
            )}
            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
              <div>
                <label htmlFor="inv-amount-naira-2" className="mb-1 block text-sm text-muted-foreground">Amount (₦)</label>
                <input id="inv-amount-naira-2"
                  type="number"
                  step="0.01"
                  min="0.01"
                  required
                  value={form.amount}
                  onChange={(e) => setForm((f) => ({ ...f, amount: e.target.value }))}
                  placeholder={`Max ${(invoice.totalDue - invoice.totalPaid) / 100}`}
                  className={INPUT_CLASSES}
                />
              </div>
              <div>
                <label htmlFor="inv-method" className="mb-1 block text-sm text-muted-foreground">Method</label>
                <select id="inv-method"
                  value={form.method}
                  onChange={(e) => setForm((f) => ({ ...f, method: e.target.value as ManualPaymentMethod }))}
                  className={INPUT_CLASSES}
                >
                  <option value="CASH">Cash</option>
                  <option value="POS">POS</option>
                  <option value="BANK_TRANSFER">Bank transfer</option>
                </select>
              </div>
              <div>
                <label htmlFor="inv-date-paid" className="mb-1 block text-sm text-muted-foreground">Date paid</label>
                <input id="inv-date-paid"
                  type="datetime-local"
                  required
                  value={form.paidAt}
                  onChange={(e) => setForm((f) => ({ ...f, paidAt: e.target.value }))}
                  className={INPUT_CLASSES}
                />
              </div>
              <div>
                <label htmlFor="inv-reference-optional" className="mb-1 block text-sm text-muted-foreground">Reference (optional)</label>
                <input id="inv-reference-optional"
                  type="text"
                  maxLength={200}
                  value={form.reference}
                  onChange={(e) => setForm((f) => ({ ...f, reference: e.target.value }))}
                  placeholder="Bank ref, POS txn ID…"
                  className={INPUT_CLASSES}
                />
              </div>
            </div>
            {recordError && <p className="text-sm text-destructive">{recordError}</p>}
            <Button type="submit" disabled={recording}>
              {recording ? "Recording…" : "Record payment"}
            </Button>
          </form>
        </div>
      )}

      {/* Pay via Paystack */}
      {PAYABLE.has(invoice.status) && (
        <div className="space-y-3 rounded-lg border p-4">
          <div>
            <h2 className="text-base font-semibold text-foreground">Pay via Paystack</h2>
            <p className="mt-0.5 text-sm text-muted-foreground">
              Redirects to Paystack checkout for the outstanding balance of{" "}
              <span className="font-mono font-medium tabular-nums">
                {formatKobo(invoice.totalDue - invoice.totalPaid)}
              </span>.
              Payment is confirmed automatically via webhook.
            </p>
          </div>
          {paystackError && <p className="text-sm text-destructive">{paystackError}</p>}
          <Button onClick={handlePayViaPaystack} disabled={initiatingPaystack}>
            {initiatingPaystack ? "Redirecting…" : "Pay outstanding balance"}
          </Button>
        </div>
      )}

      {/* Cancel */}
      {hasPermission(permissions, "payment-plan.read") && (
        <StaffInstallmentRequests invoiceId={invoice.id}
          canDecide={hasPermission(permissions, "payment-plan.create")}
          canConfigure={roles.some((role) => ["owner", "admin"].includes(role.key))}
          onApprove={() => window.location.reload()} />
      )}

      {roles.some((role) => ["owner", "admin", "bursar"].includes(role.key)) && hasPermission(permissions, "payment.read") && (
        <Button asChild variant="outline">
          <Link href={`/finance/bank-transfers?invoiceId=${encodeURIComponent(invoice.id)}`}>Review bank transfer submissions</Link>
        </Button>
      )}

      {canCancelInvoice(invoice.status, permissions) && (
        <CancelInvoiceDialog onCancelled={handleCancelled}>
          {(open, busy) => (
            <div className="invoice-actions flex flex-wrap items-center gap-3">
              <Button variant="destructive" disabled={busy} onClick={() => open(invoice)}>
                {busy ? "Cancelling…" : "Cancel invoice…"}
              </Button>
              <p className="text-sm text-muted-foreground">
                You will be asked to confirm before anything changes.
              </p>
            </div>
          )}
        </CancelInvoiceDialog>
      )}

      </section>

      {/* Refund confirmation dialog */}
      <Dialog open={refundPaymentId !== null} onOpenChange={(next) => { if (!next) setRefundPaymentId(null); }}>
        <DialogContent className="max-h-[calc(100dvh_-_2rem)] w-[calc(100%_-_2rem)] overflow-y-auto rounded-xl">
          <DialogHeader>
            <DialogTitle>Reverse payment</DialogTitle>
          </DialogHeader>
          <p className="text-sm text-muted-foreground">
            This will reverse the{" "}
            <span className="font-mono font-medium tabular-nums text-foreground">{formatKobo(refundAmount)}</span>{" "}
            payment and update the invoice balance.{" "}
            {invoice.status === "PAID" && (
              <span className="font-medium text-destructive">The invoice will become REFUNDED.</span>
            )}
          </p>
          <form onSubmit={handleRefund} className="space-y-3">
            <div>
              <label htmlFor="inv-reason" className="mb-1 block text-sm font-medium text-foreground">
                Reason <span className="text-destructive">*</span>
              </label>
              <textarea id="inv-reason"
                required
                maxLength={500}
                rows={3}
                value={refundReason}
                onChange={(e) => setRefundReason(e.target.value)}
                placeholder="e.g. Payment recorded in error, parent requested refund…"
                className="w-full rounded-md border border-input bg-background px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-destructive"
              />
            </div>
            {refundError && <p className="text-sm text-destructive">{refundError}</p>}
            <DialogFooter>
              <Button type="button" variant="outline" disabled={refunding} onClick={() => setRefundPaymentId(null)}>
                Cancel
              </Button>
              <Button type="submit" variant="destructive" disabled={refunding || !refundReason.trim()}>
                {refunding ? "Reversing…" : "Confirm reversal"}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </div>
  );
}
