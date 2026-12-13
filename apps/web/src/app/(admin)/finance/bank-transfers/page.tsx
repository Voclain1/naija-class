"use client";

import { useEffect, useRef, useState, type FormEvent } from "react";
import Link from "next/link";
import {
  BANK_TRANSFER_LIMITS,
  approveBankTransferClaimV12Schema,
  bankTransferRejectReasonValues,
  formatKobo,
  rejectBankTransferClaimSchema,
  type BankTransferClaimStatus,
  type BankTransferDuplicateRecordDto,
  type PaginatedStaffBankTransferClaimsDto,
  type ReceiptStatus,
  type StaffBankTransferClaimDto,
} from "@school-kit/types";
import { EmptyState, PageHeader, TransferField, transferAmountKobo } from "@school-kit/ui";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { saveResponseAsFile } from "@/lib/file-download";
import { ApiError } from "@/lib/api-client";
import { useAuth } from "@/lib/auth/use-auth";
import { hasPermission } from "@/lib/auth/has-permission";
import {
  approveTransferClaim, getTransferClaim, downloadTransferProof, listTransferClaims, rescanTransferProof,
  rejectTransferClaim, retryTransferReceipt, reviewTransferDuplicates,
} from "@/lib/finance/bank-transfers-api";
import { getPayment, getPaymentReceiptUrl } from "@/lib/finance/payments-api";

const select = "min-h-10 rounded-md border border-input bg-background px-3 text-sm";
const statusLabels = { PENDING: "Awaiting verification", APPROVED: "Confirmed", REJECTED: "Rejected" };
const dateTime = (value: string) => new Date(value).toLocaleString("en-NG", { timeZone: "Africa/Lagos", dateStyle: "medium", timeStyle: "short" }) + " WAT";
const message = (error: unknown) => error instanceof Error ? error.message : "The request failed. Try again.";

function httpsLink(value: string) {
  try {
    const url = new URL(value);
    return url.protocol === "https:" && !url.username && !url.password ? url.href : undefined;
  } catch {
    return undefined;
  }
}

type AllocationPreview = { verifiedKobo: number; appliedKobo: number; unappliedKobo: number };
function allocationPreview(value: unknown): AllocationPreview | undefined {
  if (typeof value !== "object" || value === null) return;
  const item = value as Partial<AllocationPreview>;
  if (typeof item.verifiedKobo === "number" && typeof item.appliedKobo === "number" && typeof item.unappliedKobo === "number") {
    return { verifiedKobo: item.verifiedKobo, appliedKobo: item.appliedKobo, unappliedKobo: item.unappliedKobo };
  }
}

function Review({ claim, canWrite, reload, onChange }: {
  claim: StaffBankTransferClaimDto;
  canWrite: boolean;
  reload: () => void;
  onChange: (claim: StaffBankTransferClaimDto) => void;
}) {
  const busyRef = useRef(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [proofNotice, setProofNotice] = useState("");
  const [duplicates, setDuplicates] = useState<BankTransferDuplicateRecordDto[]>([]);
  const [hardConflict, setHardConflict] = useState<BankTransferDuplicateRecordDto>();
  const [reviewed, setReviewed] = useState(false);
  const [useParentReference, setUseParentReference] = useState(false);
  const [receipt, setReceipt] = useState<string>();
  const [allocation, setAllocation] = useState<AllocationPreview>();
  const [destinationChanged, setDestinationChanged] = useState(claim.destinationChanged);
  const [mode, setMode] = useState<"confirm" | "reject">("confirm");

  const [receiptStatus, setReceiptStatus] = useState<ReceiptStatus>();
  const decisionPaymentId = claim.decision?.paymentId;
  const awaitingReceipt = claim.decision?.paymentStatus === "SUCCESS" && !claim.decision.receiptIssued && (claim.decision.appliedKobo ?? 0) > 0;
  useEffect(() => {
    if (!awaitingReceipt || !decisionPaymentId) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    async function check() {
      try {
        const payment = await getPayment(decisionPaymentId!);
        if (cancelled) return;
        setReceiptStatus(payment.receiptStatus);
        if (payment.receiptStatus === "ISSUED") {
          const url = await getPaymentReceiptUrl(decisionPaymentId!);
          if (!cancelled) setReceipt(httpsLink(url.url));
        } else if (payment.receiptStatus === "PENDING") timer = setTimeout(() => void check(), 5000);
      } catch { /* The retry action remains available. */ }
    }
    void check();
    return () => { cancelled = true; clearTimeout(timer); };
  }, [awaitingReceipt, decisionPaymentId]);

  async function perform(action: () => Promise<void>) {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    setError("");
    try {
      await action();
    } catch (cause) {
      if (cause instanceof ApiError && cause.code === "BANK_TRANSFER_UNAPPLIED_CONFIRMATION_REQUIRED") setAllocation(allocationPreview(cause.details));
      if (cause instanceof ApiError && cause.code === "BANK_TRANSFER_DESTINATION_CHANGED") setDestinationChanged(true);
      if (cause instanceof ApiError) {
        if (cause.code === "BANK_TRANSFER_CLAIM_NOT_PENDING" || cause.code === "BANK_TRANSFER_APPROVAL_CONFLICT") reload();
        if (cause.code === "BANK_TRANSFER_DUPLICATE_REVIEW_REQUIRED") {
          const details = cause.details as { candidates?: BankTransferDuplicateRecordDto[] } | undefined;
          setDuplicates(details?.candidates ?? []);
        }
        if (cause.code === "DUPLICATE_BANK_TRANSACTION") {
          const details = cause.details as { existing?: BankTransferDuplicateRecordDto } | undefined;
          setHardConflict(details?.existing);
        }
      }
      setError(message(cause));
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  }

  function decide(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!canWrite || claim.status !== "PENDING") return;
    const data = new FormData(event.currentTarget);
    const note = String(data.get("note") ?? "");
    if (mode === "reject") {
      const body = rejectBankTransferClaimSchema.safeParse({
        reasonCode: data.get("reason"), note, allowResubmission: data.get("resubmit") === "on",
      });
      if (!body.success) return setError("Choose a rejection reason and check your note.");
      void perform(async () => onChange(await rejectTransferClaim(claim.id, body.data)));
      return;
    }
    const amount = transferAmountKobo(String(data.get("amount") ?? ""));
    const creditedAt = new Date(String(data.get("date") ?? ""));
    const preview = (event.nativeEvent as SubmitEvent).submitter?.getAttribute("value") === "preview";
    if (!amount || Number.isNaN(creditedAt.getTime()) || (!preview && data.get("independent") !== "on")) {
      return setError("Enter the credited amount and date, and confirm you checked the bank statement.");
    }
    const body = approveBankTransferClaimV12Schema.safeParse({
      verifiedAmountKobo: Number(amount),
      bankTransactionId: useParentReference ? undefined : String(data.get("reference") ?? "").trim() || undefined,
      useParentReference,
      statementVerified: data.get("independent") === "on",
      confirmNoDuplicate: data.get("distinct-credit") === "on",
      bankCreditedAt: creditedAt.toISOString(),
      confirmUnapplied: data.get("unapplied") === "on",
      acknowledgeDestinationChange: data.get("destination") === "on",
      note,
    });
    if (!body.success) return setError("Check the credited amount, bank transaction ID and note.");
    if (preview) {
      const { verifiedAmountKobo, bankCreditedAt, bankTransactionId, useParentReference } = body.data;
      void perform(async () => {
        const result = await reviewTransferDuplicates(claim.id, { verifiedAmountKobo, bankCreditedAt, bankTransactionId, useParentReference });
        setReviewed(true);
        setDuplicates(result.candidates);
        setHardConflict(result.hardConflict ?? undefined);
      });
    } else {
      void perform(async () => {
        const result = await approveTransferClaim(claim.id, body.data);
        onChange(result.claim);
        if (result.receiptIssued) setReceipt(httpsLink((await getPaymentReceiptUrl(result.paymentId)).url));
      });
    }
  }

  const decision = claim.decision;
  return <article className="grid min-w-0 grid-cols-[minmax(0,1fr)] gap-4 rounded-xl border bg-card p-4 sm:p-5" aria-labelledby="transfer-review">
    <header>
      <h2 id="transfer-review" className="break-words text-xl font-semibold">{claim.studentName}</h2>
      <p className="text-sm text-muted-foreground">{statusLabels[claim.status]} · {claim.installmentId ? "Instalment" : "Whole invoice"}</p>
    </header>
    <dl className="grid min-w-0 gap-3 text-sm sm:grid-cols-2">
      <div><dt className="text-muted-foreground">Claimed amount</dt><dd className="font-semibold">{formatKobo(claim.claimedKobo)}</dd></div>
      <div><dt className="text-muted-foreground">Invoice balance</dt><dd data-finance-balance={claim.invoiceStatus === "OVERDUE" ? "overdue" : claim.invoiceBalanceKobo > 0 ? "outstanding" : undefined}>{formatKobo(claim.invoiceBalanceKobo)} · {claim.invoiceStatus}</dd></div>
      <div><dt className="text-muted-foreground">Current balance for this payment</dt><dd>{formatKobo(claim.targetBalanceKobo)}</dd></div>
      <div><dt className="text-muted-foreground">Payer account name</dt><dd className="break-words">{claim.payerName}</dd></div>
      <div><dt className="text-muted-foreground">Transfer date</dt><dd>{dateTime(claim.transferredAt)}</dd></div>
      <div><dt className="text-muted-foreground">Submitted</dt><dd>{dateTime(claim.submittedAt)}</dd></div>
      <div><dt className="text-muted-foreground">Reference</dt><dd className="break-all">{claim.referenceCode}{claim.bankReference && ` · ${claim.bankReference}`}</dd></div>
      <div><dt className="text-muted-foreground">Account shown at checkout</dt><dd className="break-words">{claim.destination.bankName} · {claim.destination.accountName} · {claim.destination.accountNumber}</dd></div>
    </dl>
    <div className="flex flex-wrap items-center gap-2">
      <Button variant="outline" asChild><Link href={`/finance/invoices/${encodeURIComponent(claim.invoiceId)}`}>Open invoice</Link></Button>
      {claim.proofStatus === "CLEAN" && <Button type="button" variant="outline" disabled={busy}
        onClick={() => void perform(() => downloadTransferProof(claim.id, claim.proofMime === "application/pdf" ? "pdf" : claim.proofMime === "image/png" ? "png" : "jpg"))}>
        Download scanned proof
      </Button>}
      {claim.proofStatus === "QUARANTINED" && <>
        <span role="status" className="text-sm">Proof quarantined pending a successful scan.</span>
        {canWrite && <Button type="button" variant="outline" disabled={busy} onClick={() => void perform(async () => {
          const result = await rescanTransferProof(claim.id);
          setProofNotice(result.removed ? "Unsafe proof was removed." : result.proofStatus === "CLEAN" ? "Proof passed the scan." : "Proof remains quarantined.");
          const updated = await getTransferClaim(claim.id);
          onChange(updated);
        })}>Rescan proof</Button>}
      </>}
      {proofNotice && <span role="status" className="text-sm">{proofNotice}</span>}
    </div>
    {claim.viaPublicLink && <p className="text-sm text-muted-foreground">Submitted through a public payment link.</p>}
    {claim.paidToPreviousAccount && <p className="text-sm text-muted-foreground">The payer reports sending to the previous account.</p>}
    {claim.possibleDuplicate && <p role="status" className="rounded-md bg-accent p-3 text-sm">Possible duplicate. Check the transaction ID in the bank statement and existing records.</p>}
    {destinationChanged && <p role="status" className="rounded-md bg-accent p-3 text-sm">The school’s bank details changed after checkout. Verify the credit against the account the parent used.</p>}
    {error && <p role="alert" className="text-sm text-destructive">{error} <button type="button" className="underline" onClick={reload}>Refresh claim</button></p>}
    {decision && <section className="grid gap-2 border-t pt-3 text-sm">
      <h3 className="font-semibold">Decision history</h3>
      <p>{dateTime(decision.decidedAt)} · {decision.decidedBy}</p>
      {decision.verifiedKobo !== null && <p>Verified {formatKobo(decision.verifiedKobo)} · Applied {formatKobo(decision.appliedKobo ?? 0)} · Unapplied {formatKobo(decision.unappliedKobo ?? 0)}</p>}
      {decision.rejectReasonCode && <p>{decision.rejectReasonCode.toLowerCase().replaceAll("_", " ")}{decision.rejectNote ? ` · ${decision.rejectNote}` : ""}</p>}
      {decision.paymentStatus === "SUCCESS" && decision.appliedKobo === 0 && <p>Funds recorded for reconciliation. No invoice receipt has been issued.</p>}
      {decision.paymentStatus === "REVERSED" && <p>Payment reversed.</p>}
      {decision.paymentStatus === "SUCCESS" && (decision.receiptIssued || receiptStatus === "ISSUED") && decision.paymentId && <div className="flex flex-wrap items-center gap-2">
        {decision.receiptNumber && <span>{decision.receiptNumber}</span>}
        <Button type="button" variant="outline" disabled={busy} onClick={() => void perform(async () => {
          const result = await getPaymentReceiptUrl(decision.paymentId!);
          setReceipt(httpsLink(result.url));
        })}>Request receipt link</Button>
        {receipt && <button type="button" className="p-2 font-semibold text-primary underline" onClick={() => void perform(async () => {
          await navigator.clipboard.writeText(httpsLink((await getPaymentReceiptUrl(decision.paymentId!)).url) ?? receipt);
        })}>Copy receipt link</button>}
        {receipt && <button type="button" className="p-2 font-semibold text-primary underline" onClick={() => void perform(async () => {
          const url = httpsLink((await getPaymentReceiptUrl(decision.paymentId!)).url);
          if (!url) throw new Error("Could not open the receipt.");
          const response = await fetch(url, { cache: "no-store", credentials: "omit", referrerPolicy: "no-referrer" });
          if (!response.ok) throw new Error("Could not download the receipt. Open it to print or save a copy.");
          await saveResponseAsFile(response, "schoolkit-receipt.html");
        })}>Download receipt</button>}
        {receipt && <a className="p-2 font-semibold text-primary underline" href={receipt} target="_blank" rel="noopener noreferrer">Open receipt</a>}
      </div>}
      {claim.status === "APPROVED" && decision.paymentStatus === "SUCCESS" && !decision.receiptIssued && receiptStatus !== "ISSUED" && (decision.appliedKobo ?? 0) > 0 && <p>{receiptStatus === "FAILED" ? "Payment recorded. Receipt could not be issued. Retry receipt." : "Payment recorded. Receipt is being prepared."}</p>}
      {claim.status === "APPROVED" && decision.paymentStatus === "SUCCESS" && decision.paymentId && (decision.appliedKobo ?? 0) > 0 && !decision.receiptIssued && receiptStatus !== "ISSUED" && canWrite &&
        <Button type="button" variant="outline" className="justify-self-start" disabled={busy} onClick={() => void perform(async () => {
          await retryTransferReceipt(claim.id);
          const refreshed = await getTransferClaim(claim.id);
          onChange(refreshed);
          if (refreshed.decision?.receiptIssued && refreshed.decision.paymentId) {
            setReceipt(httpsLink((await getPaymentReceiptUrl(refreshed.decision.paymentId)).url));
          }
        })}>Retry receipt only</Button>}
    </section>}
    {claim.status === "PENDING" && canWrite && <section className="grid min-w-0 grid-cols-[minmax(0,1fr)] gap-3 border-t pt-4">
      <div className="flex flex-wrap gap-2" aria-label="Review decision">
        <Button type="button" variant={mode === "confirm" ? "default" : "outline"} onClick={() => setMode("confirm")}>Confirm bank credit</Button>
        <Button type="button" variant={mode === "reject" ? "default" : "outline"} onClick={() => setMode("reject")}>Reject claim</Button>
      </div>
      <form key={mode} className="grid min-w-0 grid-cols-[minmax(0,1fr)] gap-3" onSubmit={decide} aria-busy={busy} onChange={(event) => {
        const target = event.target;
        if (target instanceof HTMLInputElement && ["amount", "reference", "date", "parent-reference"].includes(target.name)) {
          setAllocation(undefined); setDuplicates([]); setHardConflict(undefined); setReviewed(false);
        }
      }}>
        {mode === "confirm" ? <>
          <p className="text-sm text-muted-foreground">Check the school’s bank statement before confirming. A screenshot is supporting evidence only.</p>
          <div className="grid min-w-0 grid-cols-[minmax(0,1fr)] gap-3 sm:grid-cols-2">
            <TransferField title="Actual credited amount (₦)"><Input name="amount" inputMode="decimal" required /></TransferField>
            <TransferField title="Bank transaction ID (optional)"><Input name="reference" minLength={3} maxLength={64} disabled={useParentReference} /></TransferField>
            <div className="col-span-full min-w-0">
              <TransferField title="Bank credit date and time (your local time)"><Input name="date" type="datetime-local" required /></TransferField>
            </div>
          </div>
          {claim.bankReference && <label className="flex items-start gap-2 text-sm">
            <input className="mt-1 shrink-0" type="checkbox" name="parent-reference" checked={useParentReference} onChange={(event) => setUseParentReference(event.target.checked)} />
            <span className="min-w-0 [overflow-wrap:anywhere]">Use the parent’s reference ({claim.bankReference}) after finding it on the statement.</span>
          </label>}
          <p className="text-sm text-muted-foreground">Without a specific bank reference, verify the credit and review any matching payments before approving.</p>
          <Button type="submit" value="preview" formNoValidate variant="outline" disabled={busy}>Review statement matches</Button>
          {reviewed && !hardConflict && !duplicates.length && <p role="status" className="text-sm">No matching confirmed credits were found.</p>}
          {hardConflict && <p role="alert" className="text-sm">This reference was already posted for {hardConflict.studentName}. <Link className="underline" href={`/finance/invoices/${hardConflict.invoiceId}`}>Open existing invoice</Link></p>}
          {duplicates.length > 0 && <fieldset className="grid gap-2 rounded-lg border bg-accent p-3 text-sm">
            <legend>Possible matching credits</legend>
            <ul>{duplicates.map((row) => <li key={row.claimId ?? row.paymentId ?? row.invoiceId}>
              <Link className="underline" href={`/finance/invoices/${row.invoiceId}`}>{row.studentName} · {formatKobo(row.amountKobo)}</Link>
              {row.creditedAt && ` · ${dateTime(row.creditedAt)}`}{row.receiptNumber && ` · ${row.receiptNumber}`}
            </li>)}</ul>
            <label><input type="checkbox" name="distinct-credit" required /> I reviewed these entries and verified this is a separate credit.</label>
          </fieldset>}
          <label className="flex items-start gap-2 text-sm"><input className="mt-1" type="checkbox" name="independent" required /> I independently verified this credit in the bank statement.</label>
          {destinationChanged && <label className="flex items-start gap-2 text-sm"><input className="mt-1" type="checkbox" name="destination" required /> I verified which account received the transfer.</label>}
          {allocation && <div className="grid gap-2 rounded-md border bg-accent p-3 text-sm">
            <p>Verified {formatKobo(allocation.verifiedKobo)} · Applied {formatKobo(allocation.appliedKobo)} · Unapplied {formatKobo(allocation.unappliedKobo)}</p>
            <label className="flex items-start gap-2"><input className="mt-1" type="checkbox" name="unapplied" required /> Record the verified credit and leave the remaining funds unapplied.</label>
          </div>}
        </> : <>
          <TransferField title="Reason"><select className={select} defaultValue="" name="reason" required>
            <option value="" disabled>Choose a reason</option>
            {bankTransferRejectReasonValues.map((reason) => <option key={reason} value={reason}>{reason.toLowerCase().replaceAll("_", " ")}</option>)}
          </select></TransferField>
          <label className="flex items-center gap-2 text-sm"><input type="checkbox" name="resubmit" defaultChecked /> Allow the parent to correct and resubmit</label>
        </>}
        <TransferField title={mode === "reject" ? "Note for the parent (optional)" : "Verification note (optional)"}>
          <Input name="note" maxLength={BANK_TRANSFER_LIMITS.noteMax} />
        </TransferField>
        <Button className="justify-self-start" type="submit" disabled={busy || (mode === "confirm" && Boolean(hardConflict))}>
          {busy ? "Saving decision…" : mode === "confirm" ? "Confirm and record payment" : "Reject transfer submission"}
        </Button>
      </form>
    </section>}
  </article>;
}

export default function BankTransfersPage() {
  const { roles, permissions } = useAuth();
  const financeRole = roles.some((r) => ["owner", "admin", "bursar"].includes(r.key));
  const mayRead = financeRole && hasPermission(permissions, "payment.read");
  const mayWrite = financeRole && hasPermission(permissions, "payment.record");
  const [status, setStatus] = useState<BankTransferClaimStatus | "">("PENDING");
  const [page, setPage] = useState(1);
  const [invoiceId, setInvoiceId] = useState<string>();
  useEffect(() => {
    const invoice = new URLSearchParams(window.location.search).get("invoiceId");
    if (invoice && /^[a-f0-9-]{36}$/i.test(invoice)) setInvoiceId(invoice);
  }, []);
  const [search, setSearch] = useState("");
  const [data, setData] = useState<PaginatedStaffBankTransferClaimsDto>();
  const [pending, setPending] = useState<number>();
  const [selected, setSelected] = useState<string>();
  const [detail, setDetail] = useState<StaffBankTransferClaimDto>();
  const [revision, setRevision] = useState(0);
  const [error, setError] = useState("");
  const [detailError, setDetailError] = useState("");

  useEffect(() => {
    if (!mayRead) return;
    const controller = new AbortController();
    setData(undefined);
    setError("");
    void listTransferClaims({ status: status || undefined, page, limit: 25, invoiceId, signal: controller.signal })
      .then((result) => { if (!controller.signal.aborted) setData(result); })
      .catch((error: unknown) => { if (!controller.signal.aborted) setError(message(error)); });
    return () => controller.abort();
  }, [mayRead, status, page, invoiceId, revision]);

  useEffect(() => {
    if (!mayRead) return;
    const controller = new AbortController();
    void listTransferClaims({ status: "PENDING", page: 1, limit: 1, invoiceId, signal: controller.signal })
      .then((result) => { if (!controller.signal.aborted) setPending(result.total); })
      .catch(() => { if (!controller.signal.aborted) setPending(undefined); });
    return () => controller.abort();
  }, [mayRead, invoiceId, revision]);

  useEffect(() => {
    if (!selected || !mayRead) return;
    const controller = new AbortController();
    setDetailError("");
    void getTransferClaim(selected, controller.signal)
      .then((claim) => { if (!controller.signal.aborted) setDetail(claim); })
      .catch((error: unknown) => { if (!controller.signal.aborted) { setDetail(undefined); setDetailError(message(error)); } });
    return () => controller.abort();
  }, [selected, mayRead, revision]);

  useEffect(() => {
    if (selected && window.matchMedia("(max-width: 1279px)").matches) {
      document.getElementById("transfer-detail")?.focus();
    }
  }, [selected]);

  if (!mayRead) return <EmptyState title="Payment verification is restricted" body="Ask your school administrator for finance access." />;
  const text = search.trim().toLowerCase();
  const visible = data?.data.filter((claim) => [claim.studentName, claim.admissionNumber, claim.invoiceId, claim.referenceCode, claim.bankReference].some((value) => value?.toLowerCase().includes(text))) ?? [];
  const reload = () => setRevision((value) => value + 1);

  return <div className="grid gap-5">
    <div className="finance-page-heading">
      <PageHeader title="Payment verification" subtitle="Review parent bank transfer submissions against the school’s bank statement."
        actions={pending !== undefined && <span className="rounded-full bg-accent px-3 py-1 text-sm font-semibold">{pending} awaiting verification</span>} />
    </div>
    <div className="grid min-w-0 gap-4 xl:grid-cols-[minmax(0,1fr)_minmax(0,1.25fr)] xl:items-start">
      <section className={`grid min-w-0 gap-3 rounded-xl border bg-card p-4 ${selected ? "max-xl:hidden" : ""}`} aria-label="Transfer queue">
        <div className="grid min-w-0 grid-cols-[minmax(0,1fr)] gap-3 sm:grid-cols-2">
          <TransferField title="Status"><select className={select} value={status} onChange={(event) => {
            setPage(1); setStatus(event.target.value as BankTransferClaimStatus | "");
          }}>
            <option value="PENDING">Awaiting verification</option><option value="APPROVED">Confirmed</option>
            <option value="REJECTED">Rejected</option><option value="">All submissions</option>
          </select></TransferField>
          <TransferField title="Search this page"><Input value={search} onChange={(event) => setSearch(event.target.value)} placeholder="Student, invoice or reference" /></TransferField>
        </div>
        {invoiceId && <p className="break-all text-sm text-muted-foreground">Invoice {invoiceId} · <Link href="/finance/bank-transfers" onClick={() => setInvoiceId(undefined)} className="underline">Show all invoices</Link></p>}
        {error ? <p role="alert" className="text-sm text-destructive">{error} <button type="button" className="underline" onClick={reload}>Retry</button></p>
          : !data ? <p role="status" className="text-sm text-muted-foreground">Loading transfers…</p>
          : !visible.length ? <EmptyState title="No matching transfers" body="Try another status or search." />
          : <ul className="divide-y rounded-lg border">{visible.map((claim) => <li key={claim.id}>
            <button type="button" aria-pressed={selected === claim.id} className="grid w-full min-w-0 gap-1 p-3 text-left hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring aria-pressed:bg-accent"
              onClick={() => { if (selected !== claim.id) { setDetail(undefined); setSelected(claim.id); } }}>
              <span className="flex flex-wrap items-baseline justify-between gap-2 font-semibold"><span className="break-words">{claim.studentName}</span> <span>{formatKobo(claim.claimedKobo)}</span></span>
              <span className="break-all text-xs text-muted-foreground">{claim.referenceCode} · {dateTime(claim.transferredAt)}</span>
              <span className="text-xs">{statusLabels[claim.status]}{claim.hasProof && " · Proof attached"}</span>
            </button>
          </li>)}</ul>}
        {data && data.total > data.limit && <div className="flex flex-wrap items-center justify-between gap-2 text-sm">
          <Button variant="outline" disabled={page === 1} onClick={() => setPage(page - 1)}>Previous</Button>
          <span>Page {page} of {Math.ceil(data.total / data.limit)}</span>
          <Button variant="outline" disabled={page * data.limit >= data.total} onClick={() => setPage(page + 1)}>Next</Button>
        </div>}
      </section>
      {selected && <section id="transfer-detail" tabIndex={-1} aria-label="Transfer details" className="grid min-w-0 gap-2 scroll-mt-24">
        <Button type="button" variant="outline" className="w-fit xl:hidden" onClick={() => {
          setSelected(undefined);
          setDetail(undefined);
          requestAnimationFrame(() => document.querySelector<HTMLElement>('[aria-label="Transfer queue"] input')?.focus());
        }}>Back to transfer queue</Button>
      {detail && detail.id === selected ? <Review key={detail.id} claim={detail} canWrite={mayWrite} reload={reload}
        onChange={(claim) => { setDetail(claim); reload(); }} />
        : detailError ? <p role="alert" className="text-sm text-destructive">{detailError} <button type="button" className="underline" onClick={reload}>Retry</button></p>
        : <p role="status">Loading transfer details…</p>}
      </section>}
    </div>
  </div>;
}
