"use client";

// Phase 4 / Slice 4 — per-child detail: profile summary + every invoice
// (each invoice's `items` array IS the fee structure as applied to that
// term — no separate fee-structure fetch, see this slice's plan-first §2).
// Slice 5 adds the "Pay" action itself (InvoiceCard below).
//
// Fetches GET /api/portal/students/:id and .../invoices in parallel. A 403
// here means this guardian isn't linked to this student (withGuardian on
// the API side) — same generic "not found" treatment as a genuinely
// unknown id, so the page never confirms or denies another family's child
// exists at this URL.

import { InstallmentRequests } from "./installment-requests";
import Link from "@/components/portal-link";
import { useParams } from "next/navigation";
import { Suspense, useEffect, useRef, useState } from "react";

import type {
  PaystackInitResponseDto,
  PortalBankDetailsResponse,
  PortalInvoiceDto,
  PortalInvoiceListResponse,
  PortalReceiptEntryDto,
  PortalParentSummaryDto,
  PortalStudentDto,
  SchoolBankDetails,
} from "@school-kit/types";
import { invoiceStatusLabel, ONLINE_PAYMENT_NOTE } from "@school-kit/types";

import { Appear, EmptyState, PageHeader, PageSkeleton, SectionHeader } from "@school-kit/ui";

import { SignOutButton } from "@/components/sign-out-button";
import {
  buildLoginUrl,
  errorCodeFromBody,
  reasonFromErrorCode,
} from "@/lib/session-end";
import { DisciplineNotices } from "@/components/discipline-notices";
import { HealthRecord } from "@/components/health-record";
import { HostelCard } from "@/components/hostel-card";
import { HomeworkCard } from "@/components/homework-card";
import { PortalNav } from "@/components/portal-nav";
import { dueDateLabel, familyBalanceKobo, lagosTodayIso } from "@/lib/parent-home";
import { LibraryCard } from "@/components/library-card";
import { TransportCard } from "@/components/transport-card";
import { StudentPortalAccess } from "@/components/student-portal-access";
import { PhotoSubmit } from "@/components/photo-submit";
import type { PortalPaymentOptionDto, PortalPaymentOptionsDto } from "@school-kit/types";
import { portalJson } from "@/lib/portal-api";
import { useBottomSheetParam } from "@/components/bottom-sheet";
import { InvoiceBottomSheet } from "@/components/finance/invoice-bottom-sheet";
import { ReceiptDownload } from "@/components/finance/receipt-download";
import { StudentCreditCard } from "@/components/finance/student-credit-card";
import { GuardianDirectBankTransfer, type GuardianPaymentSelection } from "@/components/finance/direct-bank-transfer";
import {
  guardianCheckoutRecovery,
  isStaleCheckoutStatus,
  paystackRedirectUrl,
  resolveMethodSelection,
} from "@/lib/checkout-methods";
import { SchoolBanner } from "@/components/school-banner";
import { portalPath, schoolCodeHere } from "@/lib/portal-path";
import { usePortalRouter } from "@/lib/portal-router";

type LoadState =
  | { kind: "loading" }
  | { kind: "not-found" }
  | { kind: "error"; message: string }
  | {
      kind: "loaded";
      student: PortalStudentDto;
      invoices: PortalInvoiceDto[];
      historicalReceipts: PortalReceiptEntryDto[];
      withdrawnPendingTransferCount: number;
      // Student credit held for this child (guardians only). Absent when
      // the child has no credit entries — the card then renders nothing.
      creditBalanceKobo?: number;
      creditEntries?: PortalInvoiceListResponse["creditEntries"];
      wallet?: PortalInvoiceListResponse["wallet"];
      // Phase 5 / Slice 5. Fetched alongside the other two, but its failure is
      // NOT allowed to fail the page: a school that has never switched weekly
      // summaries on returns an empty list, and a transient error on this one
      // endpoint should not hide a parent's invoices. So it degrades to an
      // empty array rather than an error state — the section simply doesn't
      // render.
      summaries: PortalParentSummaryDto[];
      // Same degrade-don't-fail treatment as summaries: a failure on this
      // endpoint hides the transfer block, never the invoices. Already
      // resolved server-side — null when the school has not switched it on
      // or left a field blank (see PortalBankDetailsResponse).
      bankTransfer: SchoolBankDetails | null;
      bankTransferSections: PortalBankDetailsResponse["sections"];
    };

// Invoice states a parent can still pay against. Driven by the status the API
// returned — this page does no arithmetic to decide whether money is owed.
const PAYABLE_STATUSES: ReadonlySet<PortalInvoiceDto["status"]> = new Set([
  "ISSUED",
  "PARTIALLY_PAID",
  "OVERDUE",
]);

const STATUS_STYLES: Record<PortalInvoiceDto["status"], string> = {
  DRAFT: "bg-muted text-muted-foreground",
  ISSUED: "bg-blue-500/10 text-blue-600",
  PARTIALLY_PAID: "bg-amber-500/10 text-amber-600",
  PAID: "bg-emerald-500/10 text-emerald-600",
  OVERDUE: "bg-destructive/10 text-destructive",
  CANCELLED: "bg-muted text-muted-foreground",
  REFUNDED: "bg-muted text-muted-foreground",
};

// weekStart is a DATE from the API (no time-of-day, no zone). Parsed with an
// explicit UTC time and formatted in UTC so a guardian in Lagos (UTC+1) sees
// the Monday the API meant, not the Sunday before it — the exact off-by-one
// the DATE convention exists to avoid, which a naive `new Date(s)` +
// toLocaleDateString would reintroduce here at the display layer.
function formatWeek(weekStart: string | Date): string {
  const d = typeof weekStart === "string" ? new Date(`${weekStart.slice(0, 10)}T00:00:00Z`) : weekStart;
  return d.toLocaleDateString("en-NG", {
    day: "numeric",
    month: "long",
    year: "numeric",
    timeZone: "UTC",
  });
}

function formatNaira(kobo: number): string {
  return `₦${(kobo / 100).toLocaleString("en-NG", { minimumFractionDigits: 2 })}`;
}

// Paystack's business review cleared and the live key is in place
// (2026-08-13), so the "Test Mode" notice this page carried from
// 2026-07-31 is gone, along with the NEXT_PUBLIC_PAYSTACK_TEST_MODE flag
// that drove it. Removed rather than flipped to "false": that flag
// defaulted to TRUE (fail toward showing the warning), which was right
// while it existed but means a Vercel project that loses its env vars —
// something that has already happened once on this project, see CLAUDE.md
// on recreating a Vercel project — would put a "this is not a real
// payment" banner back in front of paying parents. Deleting the flag is
// the only way that cannot happen.
//
// Whether checkout is live or test is determined ENTIRELY by which
// PAYSTACK_SECRET_KEY the API holds, never by anything in this file.

async function parseErrorMessage(res: Response): Promise<string> {
  const body: unknown = await res.json().catch(() => null);
  return body !== null && typeof body === "object" && "error" in body
    ? ((body as { error?: { message?: string } }).error?.message ??
        "Something went wrong. Try again.")
    : "Could not reach the server. Try again in a moment.";
}

export default function StudentDetailPage() {
  // useSearchParams (the ?invoice= / ?homework= bottom-sheet deep links,
  // wave 11) needs a Suspense boundary; the page is unchanged behind it.
  return (
    <Suspense fallback={null}>
      <StudentDetail />
    </Suspense>
  );
}

function StudentDetail() {
  const params = useParams<{ id: string }>();
  const invoiceSheet = useBottomSheetParam("invoice");
  const router = usePortalRouter();
  const [options, setOptions] = useState<{ studentId: string; invoices: PortalPaymentOptionDto[] }>();
  const [optionsFailed, setOptionsFailed] = useState(false);
  const [invoiceRefresh, setInvoiceRefresh] = useState(0);
  const [optionsRetry, setOptionsRetry] = useState(0);
  const [state, setState] = useState<LoadState>({ kind: "loading" });

  useEffect(() => {
    const refresh = () => {
      if (document.visibilityState === "visible") {
        setInvoiceRefresh((value) => value + 1);
        setOptionsRetry((value) => value + 1);
      }
    };
    document.addEventListener("visibilitychange", refresh);
    return () => document.removeEventListener("visibilitychange", refresh);
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    void portalJson<PortalPaymentOptionsDto>(`/students/${encodeURIComponent(params.id)}/payment-options`, { signal: controller.signal })
      .then((result) => {
        if (controller.signal.aborted) return;
        // Checkout 2.0: a failed options call (404 included) must never be
        // read as "Paystack is available". No method is offered until the
        // server says which ones exist; the guardian gets a retry instead.
        if (result.ok) setOptions({ studentId: params.id, invoices: result.body.invoices });
        else setOptionsFailed(true);
      });
    return () => controller.abort();
  }, [params.id, optionsRetry]);

  useEffect(() => {
    let cancelled = false;

    async function load() {
      try {
        const [studentRes, invoicesRes, summariesRes, bankRes] = await Promise.all([
          fetch(`/api/portal/students/${params.id}`),
          fetch(`/api/portal/students/${params.id}/invoices`, { cache: "no-store" }),
          // Deliberately not included in the status checks below. See the
          // note on LoadState.summaries: this endpoint is additive, and a
          // failure here must not take the page down.
          fetch(`/api/portal/students/${params.id}/summaries`).catch(() => null),
          // Additive in the same way — see LoadState.bankTransfer.
          fetch(`/api/portal/bank-details`).catch(() => null),
        ]);

        if (studentRes.status === 401 || invoicesRes.status === 401) {
          // Say WHY, and remember which child's page they were on (F-10).
          // Read the code off whichever response actually 401'd.
          const unauthorised = studentRes.status === 401 ? studentRes : invoicesRes;
          // Blank the page BEFORE anything else. A redirect is not instant,
          // and until it lands this component would otherwise keep rendering
          // whatever was already loaded — a child's name and fee balance, on
          // a screen whose session has just been rejected. Dropping back to
          // "loading" makes "no stale protected content after a 401" a
          // property of the component rather than a race against navigation.
          //
          // This matters most on the shared-device Back path: the browser
          // restores the rendered page, the refetch 401s, and the gap before
          // the redirect is exactly the window someone else could read.
          if (!cancelled) setState({ kind: "loading" });
          const errBody: unknown = await unauthorised.json().catch(() => null);
          router.replace(
            buildLoginUrl({
              reason: reasonFromErrorCode(errorCodeFromBody(errBody)),
              next: `${window.location.pathname}${window.location.search}`,
            }),
          );
          return;
        }
        // Checked together, not just studentRes: both endpoints run the
        // same withGuardian() check independently, so in normal operation
        // they always agree — but they're fetched in parallel, and a
        // guardian-unlink race between the two requests could make only
        // one of them fail. Without this, that case would fall through to
        // the generic-message branch below and surface withGuardian's raw
        // "Guardian is not linked to this student" — more specific than
        // the deliberately generic treatment the student-fetch 403 gets,
        // and inconsistent depending on which request happened to fail.
        if (
          studentRes.status === 403 ||
          studentRes.status === 404 ||
          invoicesRes.status === 403 ||
          invoicesRes.status === 404
        ) {
          if (!cancelled) setState({ kind: "not-found" });
          return;
        }
        if (!studentRes.ok) {
          const message = await parseErrorMessage(studentRes);
          if (!cancelled) setState({ kind: "error", message });
          return;
        }
        if (!invoicesRes.ok) {
          const message = await parseErrorMessage(invoicesRes);
          if (!cancelled) setState({ kind: "error", message });
          return;
        }

        const student = (await studentRes.json()) as PortalStudentDto;
        const { data: invoices, historicalReceipts = [], withdrawnPendingTransferCount = 0, creditBalanceKobo, creditEntries, wallet } = (await invoicesRes.json()) as PortalInvoiceListResponse;

        let summaries: PortalParentSummaryDto[] = [];
        if (summariesRes?.ok) {
          try {
            summaries = ((await summariesRes.json()) as { data: PortalParentSummaryDto[] }).data;
          } catch {
            // Malformed body — same treatment as a failed fetch: no section.
            summaries = [];
          }
        }

        let bankTransfer: SchoolBankDetails | null = null;
        let bankTransferSections: PortalBankDetailsResponse["sections"] = [];
        if (bankRes?.ok) {
          try {
            const body = (await bankRes.json()) as PortalBankDetailsResponse;
            bankTransfer = body.bankTransfer ?? null;
            bankTransferSections = body.sections ?? [];
          } catch {
            bankTransfer = null;
          }
        }

        if (!cancelled) setState({ kind: "loaded", student, invoices, historicalReceipts, withdrawnPendingTransferCount, creditBalanceKobo, creditEntries, wallet, summaries, bankTransfer, bankTransferSections });
      } catch {
        if (!cancelled) {
          setState({
            kind: "error",
            message: "Could not reach the server. Try again in a moment.",
          });
        }
      }
    }

    void load();
    return () => {
      cancelled = true;
    };
  }, [params.id, router, invoiceRefresh]);

  const selectedInvoice =
    state.kind === "loaded" && invoiceSheet.selectedId
      ? (state.invoices.find((item) => item.id === invoiceSheet.selectedId) ??
        null)
      : null;

  return (
    <main className="mx-auto flex min-h-screen w-full max-w-2xl flex-col gap-6 px-4 pb-28 pt-6 sm:pb-10 sm:pt-10 lg:has-[[data-payment-checkout]]:max-w-5xl">
      <SchoolBanner />
      <PortalNav />
      {/* Sign out is reachable from EVERY authenticated surface, not just
          the home page — a guardian who lands here from an emailed link
          should not have to navigate back to find it (F-06). */}
      <div className="flex flex-wrap items-center justify-between gap-4">
        <Link href="/" className="flex min-h-11 items-center text-sm font-medium text-muted-foreground hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
          ← Back to your children
        </Link>
        <SignOutButton />
      </div>

      {state.kind === "loading" && <PageSkeleton rows={4} />}

      {state.kind === "not-found" && (
        <p role="alert" className="text-sm text-destructive">
          We couldn&apos;t find that child on your account.
        </p>
      )}

      {state.kind === "error" && (
        <p role="alert" className="text-sm text-destructive">
          {state.message}
        </p>
      )}

      {state.kind === "loaded" && (
        // The whole page arrives as one, where the skeleton was (D5).
        <Appear className="flex flex-col gap-6">
          <PageHeader
            title={`${state.student.firstName} ${state.student.lastName}`}
            subtitle={`${state.student.admissionNumber}${
              state.student.currentEnrollment
                ? ` · ${state.student.currentEnrollment.classArm.classLevel.name} ${state.student.currentEnrollment.classArm.name}`
                : " · Not enrolled this term"
            }`}
          />

          {/* Account access sits directly under the header, above both
              weekly updates and invoices. It is the only control on this page
              that changes what the child can DO, and a parent reaching for it
              (often because something has gone wrong) should not have to
              scroll past a bill to find it. */}
          <StudentPortalAccess
            studentId={state.student.id}
            firstName={state.student.firstName}
          />
          <PhotoSubmit endpoint={`/api/portal/students/${state.student.id}/photo`} title="Child photo" />

          {/* Phase 9 / CP2.3: approved suspensions and exclusions. Absent when
              there are none. */}
          <DisciplineNotices studentId={state.student.id} />

          <section className="flex flex-col gap-2 rounded-lg border bg-card p-4 shadow-sm">
            <h2 className="text-lg font-semibold tracking-tight">Attendance</h2>
            <p className="text-sm text-muted-foreground">
              Today and recent school days, as marked in the class register.
            </p>
            <Link
              href={`/students/${state.student.id}/attendance`}
              className="flex min-h-11 items-center text-sm font-medium text-primary hover:underline"
            >
              View attendance
            </Link>
          </section>

          {/* Phase 9 / CP4.1: homework, handed-in work and released marks. */}
          <HomeworkCard studentId={state.student.id} />

          <section className="flex flex-col gap-2 rounded-lg border bg-card p-4 shadow-sm">
            <h2 className="text-lg font-semibold tracking-tight">Results</h2>
            <p className="text-sm text-muted-foreground">
              Report cards the school has released for this child.
            </p>
            <Link
              href={`/students/${state.student.id}/results`}
              className="flex min-h-11 items-center text-sm font-medium text-primary hover:underline"
            >
              View released results
            </Link>
          </section>

          {/* Phase 9 / CP3.1: the child's health record, read-only. */}
          <HealthRecord studentId={state.student.id} />

          {/* Phase 9 / CP5.3: the child's school bus this term. Absent with no place. */}
          <TransportCard studentId={state.student.id} />
          {/* Phase 9 / CP6b.2: the child's hostel bed this term. Absent for a day pupil. */}
          <HostelCard studentId={state.student.id} />
          <LibraryCard studentId={state.student.id} />

          {/* Phase 8 / CP4 (docs/modules/phase-8.md §18 D39): the class timetable the school PUBLISHED. */}
          <section className="flex flex-col gap-2 rounded-lg border bg-card p-4 shadow-sm">
            <h2 className="text-lg font-semibold tracking-tight">Timetable</h2>
            <p className="text-sm text-muted-foreground">Your child&apos;s class timetable for this term, as published by the school.</p>
            <Link
              href={`/students/${state.student.id}/timetable`}
              className="flex min-h-11 items-center text-sm font-medium text-primary hover:underline"
            >
              View class timetable
            </Link>
          </section>

          {/* Weekly updates sit ABOVE invoices deliberately: a parent opening
              their child's page is more often checking on the child than on a
              bill, and this is the only section here that changes week to
              week. The section is absent entirely when the school hasn't
              switched the feature on — no empty state, because "your school
              doesn't do this" is not something a parent needs told. */}
          {state.summaries.length > 0 && (
            <section className="flex flex-col gap-3">
              <SectionHeader title="Weekly updates" />
              {state.summaries.map((s) => (
                <article key={s.id} className="rounded-lg border bg-card p-4">
                  <p className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
                    Week of {formatWeek(s.weekStart)}
                  </p>
                  <p className="mt-2 whitespace-pre-wrap break-words text-sm leading-relaxed">{s.summary}</p>
                </article>
              ))}
            </section>
          )}

          <section className="flex flex-col gap-3">
            <SectionHeader title="Fees and invoices" />
            {state.invoices.length > 0 && (
              <p className="text-sm text-muted-foreground">
                {familyBalanceKobo(state.invoices) > 0
                  ? `Balance for ${state.student.firstName}: ${formatNaira(familyBalanceKobo(state.invoices))}. Each invoice below shows what it is for, what you have paid, and when it is due.`
                  : `No balance outstanding for ${state.student.firstName}. Receipts stay below for your records.`}
              </p>
            )}

            <StudentCreditCard
              studentId={state.student.id}
              firstName={state.student.firstName}
              wallet={state.wallet}
              creditBalanceKobo={state.creditBalanceKobo}
              creditEntries={state.creditEntries}
              invoices={state.invoices}
            />

            {state.invoices.length === 0 && (
              <EmptyState
                title="No invoices yet for this child."
                body="When the school issues one, it appears here with a way to pay."
              />
            )}

            {state.invoices.filter((invoice) => invoice.status !== "DRAFT").length > 1 && (
              <p className="text-sm">
                <ReceiptDownload kind="invoices-zip" path={`/api/portal/students/${encodeURIComponent(params.id)}/invoices.zip`} />
              </p>
            )}

            {state.invoices.map((invoice) => (
              <InvoiceCard key={invoice.id} invoice={invoice} onViewSummary={() => invoiceSheet.open(invoice.id)} methodsLoading={options?.studentId !== params.id && !optionsFailed}
                methodsFailed={optionsFailed} onRetryMethods={() => { setOptionsFailed(false); setOptionsRetry((n) => n + 1); }}
                onStaleBalance={() => { setInvoiceRefresh((n) => n + 1); setOptionsRetry((n) => n + 1); }}
                option={options?.studentId === params.id ? options.invoices.find((item) => item.invoiceId === invoice.id) : undefined} />
            ))}

            {/* Wave 11 (parent only): read-only invoice summary sheet.
                Paying stays on the cards above; the sheet starts no
                checkout and fetches nothing new. */}
            {selectedInvoice ? (
              <InvoiceBottomSheet
                invoice={selectedInvoice}
                childFirstName={state.student.firstName}
                ids={state.invoices.map((item) => item.id)}
                onClose={invoiceSheet.close}
                onStep={invoiceSheet.step}
              />
            ) : null}

            {state.withdrawnPendingTransferCount > 0 && (
              <p className="rounded-lg border border-amber-300 p-3 text-sm" role="status">
                {state.withdrawnPendingTransferCount === 1
                  ? "A bank transfer for a cancelled invoice is still awaiting school verification."
                  : `${state.withdrawnPendingTransferCount} bank transfers for cancelled invoices are still awaiting school verification.`}
              </p>
            )}

            {state.historicalReceipts.length > 0 && (
              <section aria-label="Payments on withdrawn invoices" className="rounded-lg border p-4 text-sm">
                <h3 className="font-semibold">Payments on withdrawn invoices</h3>
                {state.historicalReceipts.map((receipt) => <div key={receipt.paymentId} className="mt-3">
                  <p>Funds received: {formatNaira(receipt.amountKobo)} · Applied: {formatNaira(receipt.appliedKobo)}
                    {receipt.unappliedKobo > 0 && <> · Held for school review: {formatNaira(receipt.unappliedKobo)}</>}
                    {receipt.receiptNumber ? ` · ${receipt.receiptNumber}` : ""}</p>
                  {receipt.receiptAvailable ? <ReceiptDownload path={`/api/portal/students/${encodeURIComponent(params.id)}/payments/${encodeURIComponent(receipt.paymentId)}/receipt.pdf`} />
                    : <p>{receipt.receiptStatus === "VOID" ? "Payment reversed" : receipt.receiptStatus === "UNAPPLIED" ? "Funds awaiting reconciliation" : "Receipt unavailable"}</p>}
                </div>)}
              </section>
            )}

            {/* Below the invoices, not above: card payment stays the primary
                path (it settles the invoice automatically), and transfer is
                the alternative. Absent entirely when nothing is owed or the
                school has not enabled it — no empty state. */}
            {state.bankTransfer &&
              state.invoices.some((invoice) => PAYABLE_STATUSES.has(invoice.status)) && (
                <BankTransferCard
                  details={state.bankTransfer}
                  admissionNumber={state.student.admissionNumber}
                />
              )}
            {state.bankTransferSections.map((section) =>
              state.invoices.some((invoice) => PAYABLE_STATUSES.has(invoice.status)) ? (
                <BankTransferCard
                  key={section.section}
                  details={section.bankTransfer}
                  admissionNumber={state.student.admissionNumber}
                  sectionLabel={section.label}
                />
              ) : null,
            )}
          </section>
        </Appear>
      )}
    </main>
  );
}

// The school's own account, for parents who would rather transfer than pay by
// card. Plan-first: docs/modules/school-bank-details.md.
//
// The copy is careful about one thing in particular: a transfer does NOT
// update the invoice above. Card payments settle through Paystack's webhook;
// a transfer only reaches the ledger when the school records it by hand
// (Record payment). A parent who transfers and then sees "Balance ₦…" still
// showing needs to have been told that is expected, or they pay twice.
function BankTransferCard({
  details,
  admissionNumber,
  sectionLabel,
}: {
  details: SchoolBankDetails;
  admissionNumber: string;
  sectionLabel?: string;
}) {
  const [copied, setCopied] = useState(false);

  async function onCopy() {
    try {
      await navigator.clipboard.writeText(details.bankAccountNumber);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      // Clipboard can be unavailable (insecure context, denied permission).
      // The number is on screen and selectable, so failing quietly is fine.
    }
  }

  return (
    <section
      aria-labelledby="bank-transfer-heading"
      className="flex flex-col gap-3 rounded-lg border bg-card p-4 shadow-sm"
    >
      <div className="flex flex-col gap-0.5">
        <h3 id="bank-transfer-heading" className="font-medium">
          {sectionLabel ? `Prefer to pay by bank transfer? (${sectionLabel})` : "Prefer to pay by bank transfer?"}
        </h3>
        <p className="text-sm text-muted-foreground">
          You can transfer directly to the school&apos;s account.
        </p>
      </div>

      <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1.5 text-sm">
        <dt className="text-muted-foreground">Bank</dt>
        <dd className="min-w-0 break-words font-medium">{details.bankName}</dd>
        <dt className="text-muted-foreground">Account name</dt>
        <dd className="min-w-0 break-words font-medium">{details.bankAccountName}</dd>
        <dt className="text-muted-foreground">Account number</dt>
        <dd className="flex flex-wrap items-center gap-2">
          <span className="font-medium tabular-nums tracking-wide">{details.bankAccountNumber}</span>
          <button
            type="button"
            onClick={onCopy}
            className="flex min-h-11 items-center rounded-md border px-3 py-1 text-xs font-medium hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            {copied ? "Copied" : "Copy"}
          </button>
          <span aria-live="polite" className="sr-only">
            {copied ? "Account number copied" : ""}
          </span>
        </dd>
      </dl>

      <p className="text-xs text-muted-foreground">
        Use admission number <span className="font-medium text-foreground">{admissionNumber}</span>{" "}
        as the transfer description so the school can match your payment. A transfer is not shown
        on this page straight away — the invoice updates once the school has recorded it.
      </p>
    </section>
  );
}

type PayState =
  | { kind: "idle" }
  | { kind: "starting" }
  | { kind: "error"; message: string };

// Phase 4 / Slice 5 — the "Pay" action. No amount input: the server always
// charges the exact outstanding balance (see PortalPaymentsService's own
// comment on why), so this is a single button, not a form. A 409 here
// (INVOICE_ALREADY_PAID, PAYMENT_ALREADY_IN_PROGRESS) is a normal, expected
// outcome — e.g. a second tab, or a page the guardian didn't realise was
// already paid — shown inline via the server's own message, not a generic
// failure, matching how INVOICE_ALREADY_PAID's error message reads as
// production copy already ("This invoice is already fully paid.").
function InvoiceCard({ invoice, option, methodsLoading, methodsFailed, onRetryMethods, onStaleBalance, onViewSummary }: {
  invoice: PortalInvoiceDto; option?: PortalPaymentOptionDto; methodsLoading: boolean; methodsFailed: boolean; onRetryMethods: () => void; onStaleBalance: () => void;
  onViewSummary: () => void;
}) {
  const [payState, setPayState] = useState<PayState>({ kind: "idle" });
  const paying = useRef(false);
  // Guardian idempotency (docs/checkout-v2-api.md): one requestId per click
  // intent, retained across network/ambiguous retries so a replay resumes
  // the same attempt instead of creating a second provider session. A new
  // target is a new intent; a definitive server rejection clears it.
  const payIntent = useRef<{ installmentId: string | null; requestId: string } | undefined>(undefined);
  const [selection, setSelection] = useState<GuardianPaymentSelection>();
  const [pendingTransfers, setPendingTransfers] = useState(invoice.pendingBankTransferClaims ?? 0);
  const balance = invoice.totalDue - invoice.totalPaid;
  const canPay = PAYABLE_STATUSES.has(invoice.status) && balance > 0;

  async function onPay(installmentId?: string) {
    // Duplicate clicks must not start two provider sessions. The ref (not
    // state) closes the same-tick double-click window; the stable
    // requestId below makes even a retry after a lost response resume the
    // same server attempt.
    if (paying.current) return;
    paying.current = true;
    setPayState({ kind: "starting" });
    const target = installmentId ?? null;
    if (payIntent.current?.installmentId !== target) {
      payIntent.current = { installmentId: target, requestId: crypto.randomUUID() };
    }
    const requestId = payIntent.current.requestId;
    try {
      const res = await fetch(
        `/api/portal/students/${invoice.studentId}/invoices/${invoice.id}/pay`,
        // At the school's own address, Paystack returns the parent there,
        // where their sign-in lives (docs/modules/school-hosted-apps.md).
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            returnTo: schoolCodeHere() ? "school" : "portal",
            installmentId,
            requestId,
          }),
        },
      );
      const body: unknown = await res.json().catch(() => null);
      if (!res.ok) {
        // Pending-attempt recovery: an earlier attempt already exists.
        // Verify it (server-side) before offering any new attempt; the
        // callback page polls the same reference to a terminal answer.
        const recovery = guardianCheckoutRecovery(body);
        if (recovery) {
          const verify = await fetch(
            `/api/portal/payments/${encodeURIComponent(recovery.reference)}`,
            { cache: "no-store" },
          ).catch(() => null);
          const payment = verify?.ok
            ? ((await verify.json().catch(() => null)) as { status?: string } | null)
            : null;
          if (payment?.status === "SUCCESS" || payment?.status === "PENDING") {
            // Stay locked while the browser leaves for verification.
            window.location.href = portalPath(`/payments/callback?reference=${encodeURIComponent(recovery.reference)}`);
            return;
          }
          if (payment?.status === "FAILED" || payment?.status === "REVERSED") {
            // The existing attempt is dead: a fresh intent may start.
            payIntent.current = undefined;
            onStaleBalance();
            paying.current = false;
            setPayState({
              kind: "error",
              message: "Your earlier payment attempt did not go through. No charge was applied — you can try again.",
            });
            return;
          }
          // Could not verify: keep the intent and say so plainly. Offering
          // a new attempt here is how a guardian gets charged twice.
          paying.current = false;
          setPayState({
            kind: "error",
            message: "A payment attempt is already in progress and we could not confirm it yet. Please do not pay again — check this invoice in a few minutes, or contact the school.",
          });
          return;
        }
        const message =
          body !== null && typeof body === "object" && "error" in body
            ? ((body as { error?: { message?: string } }).error?.message ??
                "Something went wrong. Try again.")
            : "Could not reach the server. Try again in a moment.";
        // 409 = stale balance / method changed. Re-read the invoice and
        // methods so the next choice is made on current figures. The
        // server definitively rejected this intent, so clear it: the next
        // click is a new intent against refreshed figures.
        if (isStaleCheckoutStatus(res.status)) onStaleBalance();
        payIntent.current = undefined;
        paying.current = false;
        setPayState({ kind: "error", message });
        return;
      }
      const redirect = paystackRedirectUrl(
        (body as PaystackInitResponseDto | null)?.authorizationUrl,
      );
      if (!redirect) {
        // Ambiguous initiation: the attempt may exist server-side. Keep
        // the requestId — retrying resumes that same attempt and cannot
        // create a second one. Do not claim no payment was taken.
        paying.current = false;
        setPayState({
          kind: "error",
          message: "We could not open the payment page. If money left your account, please do not pay again. Tap Pay with Paystack again to resume the same payment, or contact the school.",
        });
        return;
      }
      // Stay locked while the browser leaves: unlocking here would reopen
      // the duplicate-session window during navigation.
      window.location.href = redirect;
    } catch {
      // Lost response: the attempt may have been created. Retain the
      // requestId so the retry is a replay, not a new attempt.
      paying.current = false;
      setPayState({
        kind: "error",
        message: "Could not reach the server. Tap Pay with Paystack again to resume the same payment — it will not create a second one.",
      });
    }
  }

  const methodSelection = resolveMethodSelection({ option, loading: methodsLoading, failed: methodsFailed });
  function choosePayment(target: GuardianPaymentSelection) {
    // Explicit method selection always comes next — even with one method.
    // Tapping Pay on the invoice never auto-redirects to Paystack and never
    // silently creates a bank-transfer checkout (Checkout 2.0).
    if (methodSelection.kind !== "methods") return;
    const live = option?.targets.find((item) => item.installmentId === target.installmentId);
    if (!live || live.payableKobo <= 0) return;
    setPayState({ kind: "idle" });
    setSelection({ ...target, amount: live.payableKobo, label: live.label });
  }
  const noMethod = methodSelection.kind === "none";
  const methodsUnavailable = methodSelection.kind === "unavailable";

  return (
    <div className="flex flex-col gap-3 rounded-lg border bg-card p-4 shadow-sm">
      <div className="flex items-center justify-between gap-3">
        <div className="flex min-w-0 flex-col gap-0.5">
          <span className="break-words font-medium">{invoice.term.name}</span>
          {/* Phase 9 / CP5.1 — charges raised after the term's invoice. */}
          {invoice.supplementary && (
            <span className="text-xs text-muted-foreground">Supplementary invoice</span>
          )}
          {invoice.dueDate && (
            <span className="text-xs text-muted-foreground">
              <time dateTime={invoice.dueDate.slice(0, 10)}>
                {dueDateLabel(invoice.dueDate, lagosTodayIso(), balance > 0)}
              </time>
            </span>
          )}
        </div>
        <span className="flex shrink-0 flex-col items-end gap-1">
          <span
            className={`rounded-full px-2 py-0.5 text-xs font-medium ${STATUS_STYLES[invoice.status]}`}
          >
            {invoiceStatusLabel[invoice.status]}
          </span>
          <button
            type="button"
            onClick={onViewSummary}
            aria-label={`View summary of ${invoice.term.name} invoice`}
            className="flex min-h-11 items-center rounded-md px-2 text-sm font-semibold text-primary hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            View summary
          </button>
        </span>
      </div>
      {invoice.status !== "DRAFT" && (
        <p className="text-sm">
          <ReceiptDownload kind="invoice" path={`/api/portal/students/${encodeURIComponent(invoice.studentId)}/invoices/${encodeURIComponent(invoice.id)}/invoice.pdf`} />
        </p>
      )}

      <ul className="flex flex-col gap-1 text-sm">
        {invoice.items.map((item, idx) => (
          <li key={(item.feeItemId ?? item.chargeId ?? "") + idx} className="flex flex-col gap-0.5">
            <div className="flex items-start justify-between gap-3">
              <span className="min-w-0 break-words">
                {item.categoryName} — {item.feeName}
              </span>
              <span className="shrink-0 tabular-nums">{formatNaira(item.amount)}</span>
            </div>
            {item.discountsApplied.map((discount) => (
              <div
                key={discount.ruleId}
                className="flex items-start justify-between gap-3 pl-4 text-xs text-emerald-600"
              >
                <span className="min-w-0 break-words">{discount.ruleName}</span>
                <span className="shrink-0 tabular-nums">-{formatNaira(discount.discountAmount)}</span>
              </div>
            ))}
          </li>
        ))}
      </ul>

      <div className="flex flex-col gap-1 border-t pt-3 text-sm">
        <div className="flex items-center justify-between font-medium">
          <span>Total due</span>
          <span className="shrink-0 tabular-nums">{formatNaira(invoice.totalDue)}</span>
        </div>
        <div className="flex items-center justify-between text-muted-foreground">
          <span>Paid so far</span>
          <span className="shrink-0 tabular-nums">{formatNaira(invoice.totalPaid)}</span>
        </div>
        <div className="flex items-center justify-between font-medium">
          <span>Balance</span>
          <span className="shrink-0 tabular-nums">{formatNaira(balance)}</span>
        </div>
      </div>

      {pendingTransfers > 0 && <p role="status" className="rounded-lg border border-[#E0A52E] bg-[#F7F5EF] p-3 text-sm font-medium text-[#0E5C43]">
        {pendingTransfers === 1 ? "A bank transfer is" : `${pendingTransfers} bank transfers are`} awaiting school confirmation. The balance updates after verification.
      </p>}

      {(invoice.installments?.length ?? 0) > 0 && (
        <section className="space-y-2 border-t pt-3">
          <h4 className="text-sm font-semibold">Payment schedule</h4>
          <ol className="space-y-2 text-sm">
            {invoice.installments?.map((item, index) => (
              <li key={item.id} className="flex flex-wrap items-baseline justify-between gap-1">
                <span>Instalment {index + 1} · <time dateTime={item.dueDate.slice(0, 10)}>{dueDateLabel(item.dueDate, lagosTodayIso(), item.outstanding > 0)}</time></span>
                <span className="tabular-nums">
                  {item.outstanding === 0 ? "Paid" : canPay ? (
                    <button type="button" className="min-h-11 rounded-md border px-3 py-1.5 font-medium disabled:cursor-not-allowed disabled:opacity-50"
                      disabled={methodSelection.kind !== "methods" || payState.kind === "starting" || Boolean(selection)} onClick={() => choosePayment({ installmentId: item.id, amount: item.outstanding, label: `Instalment ${index + 1}` })}>
                      Pay {formatNaira(item.outstanding)}
                    </button>
                  ) : "Closed"}
                </span>
                {Boolean(item.paymentHistory?.length) && (
                  <ul className="w-full space-y-1 text-xs text-muted-foreground" aria-label="Payment history">
                    {item.paymentHistory?.map((payment) => (
                      <li key={payment.id}>
                        {payment.status === "REVERSED" ? "Reversed" : payment.allocatedKobo ? "Applied" : "Awaiting reconciliation"}
                        {" · "}{formatNaira(payment.allocatedKobo)}
                        {payment.receiptNumber && <> · Receipt {payment.receiptNumber}
                          {!invoice.receipts && payment.status === "SUCCESS" && payment.allocatedKobo > 0 && <> · <ReceiptDownload
                            path={`/api/portal/students/${encodeURIComponent(invoice.studentId)}/payments/${encodeURIComponent(payment.id)}/receipt.pdf`} /></>}
                        </>}
                      </li>
                    ))}
                  </ul>
                )}
              </li>
            ))}
          </ol>
        </section>
      )}

      {(!invoice.installments?.length && ["ISSUED", "PARTIALLY_PAID"].includes(invoice.status)) && (
        <InstallmentRequests invoice={invoice} />
      )}

      <GuardianDirectBankTransfer invoice={invoice} option={option} selection={selection} onCloseSelection={() => setSelection(undefined)}
        payStarting={payState.kind === "starting"}
        onPaystack={(installmentId) => void onPay(installmentId)} onPending={setPendingTransfers} />

      {canPay && methodsLoading && <p role="status" className="text-sm text-muted-foreground">Checking available payment methods…</p>}
      {canPay && methodsUnavailable && <p role="alert" className="text-sm">Could not check payment methods. <button type="button" className="inline-flex min-h-11 items-center px-2 font-medium underline" onClick={onRetryMethods}>Retry</button> or contact the school.</p>}
      {canPay && noMethod && <p className="text-sm text-muted-foreground">No payment method is available online. Contact the school to pay this invoice.</p>}
      {Boolean(invoice.receipts?.length) && <section aria-label="Receipts" className="grid gap-2 border-t pt-3">
        <h4 className="font-semibold">Receipts</h4>
        {invoice.receipts?.map((receipt) => <div key={receipt.paymentId} id={`receipt-${receipt.paymentId}`} className="scroll-mt-4 rounded-lg border border-slate-200 p-3 text-sm">
          <p>{receipt.method.replaceAll("_", " ")} · Received {formatNaira(receipt.amountKobo)} · Applied {formatNaira(receipt.appliedKobo)}
            {receipt.unappliedKobo > 0 && <> · Held for school review {formatNaira(receipt.unappliedKobo)}</>}
            {receipt.receiptAvailable && receipt.receiptNumber && ` · ${receipt.receiptNumber}`}</p>
          {receipt.receiptAvailable ? <ReceiptDownload path={`/api/portal/students/${encodeURIComponent(invoice.studentId)}/payments/${encodeURIComponent(receipt.paymentId)}/receipt.pdf`} />
            : receipt.receiptStatus === "PENDING" ? <p>Receipt being prepared</p>
              : receipt.receiptStatus === "FAILED" ? <p>Receipt delayed. Contact the school if it remains unavailable.</p>
                : receipt.receiptStatus === "UNAPPLIED" ? <p>Funds awaiting reconciliation</p>
                  : receipt.receiptStatus === "VOID" ? <p>Payment reversed</p> : null}
        </div>)}
      </section>}
      {payState.kind === "error" && (
        <p role="alert" className="text-sm text-destructive">
          {payState.message}
        </p>
      )}

      {/* Pay stays visible but disabled until the server confirms a method
          exists (Checkout 2.0 contract); online-payment copy only shows
          with a real method, so it never implies Paystack is available
          when the school enabled nothing (2026-12-19 audit). */}
      {canPay && !selection && (
        <div className="flex flex-col gap-1.5">
          <button
            type="button"
            onClick={() => choosePayment({ installmentId: null, amount: balance, label: "Whole invoice" })}
            disabled={methodSelection.kind !== "methods" || payState.kind === "starting"}
            className="h-11 rounded-md bg-primary text-sm font-medium text-primary-foreground disabled:cursor-not-allowed disabled:opacity-50"
          >
            {payState.kind === "starting" ? "Starting payment…" : `Pay full balance · ${formatNaira(balance)}`}
          </button>
          {methodSelection.kind === "methods" && <p className="text-xs text-muted-foreground">{ONLINE_PAYMENT_NOTE}</p>}
        </div>
      )}
    </div>
  );
}
