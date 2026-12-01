"use client";

import { useEffect, useRef, useState, type FormEvent } from "react";
import Link from "next/link";
import {
  BANK_TRANSFER_LIMITS,
  approveBankTransferClaimSchema,
  bankTransferRejectReasonValues,
  formatKobo,
  rejectBankTransferClaimSchema,
  type BankTransferClaimStatus,
  type PaginatedStaffBankTransferClaimsDto,
  type StaffBankTransferClaimDto,
} from "@school-kit/types";
import { EmptyState, PageHeader, TransferField, transferAmountKobo } from "@school-kit/ui";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { ApiError } from "@/lib/api-client";
import { useAuth } from "@/lib/auth/use-auth";
import { hasPermission } from "@/lib/auth/has-permission";
import {
  approveTransferClaim, getTransferClaim, downloadTransferProof, listTransferClaims, rescanTransferProof,
  rejectTransferClaim, retryTransferReceipt,
} from "@/lib/finance/bank-transfers-api";
import { getPaymentReceiptUrl } from "@/lib/finance/payments-api";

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
  const [receipt, setReceipt] = useState<string>();
  const [allocation, setAllocation] = useState<AllocationPreview>();
  const [destinationChanged, setDestinationChanged] = useState(claim.destinationChanged);
  const [mode, setMode] = useState<"confirm" | "reject">("confirm");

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
      if (cause instanceof ApiError && cause.code === "BANK_TRANSFER_CLAIM_NOT_PENDING") reload();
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
    if (!amount || Number.isNaN(creditedAt.getTime()) || data.get("independent") !== "on") {
      return setError("Enter the credited amount and date, and confirm you checked the bank statement.");
    }
    const body = approveBankTransferClaimSchema.safeParse({
      verifiedAmountKobo: Number(amount),
      bankTransactionId: data.get("reference"),
      bankCreditedAt: creditedAt.toISOString(),
      confirmUnapplied: data.get("unapplied") === "on",
      acknowledgeDestinationChange: data.get("destination") === "on",
      note,
    });
    if (!body.success) return setError("Check the credited amount, bank transaction ID and note.");
    void perform(async () => onChange((await approveTransferClaim(claim.id, body.data)).claim));
  }

  const decision = claim.decision;
  return <article className="grid min-w-0 gap-4 rounded-xl border bg-card p-5" aria-labelledby="transfer-review">
    <header>
      <h2 id="transfer-review" className="break-words text-xl font-semibold">{claim.studentName}</h2>
      <p className="text-sm text-muted-foreground">{statusLabels[claim.status]} · {claim.installmentId ? "Instalment" : "Whole invoice"}</p>
    </header>
    <dl className="grid min-w-0 gap-3 text-sm sm:grid-cols-2">
      <div><dt className="text-muted-foreground">Claimed amount</dt><dd className="font-semibold">{formatKobo(claim.claimedKobo)}</dd></div>
      <div><dt className="text-muted-foreground">Invoice balance</dt><dd>{formatKobo(claim.invoiceBalanceKobo)} · {claim.invoiceStatus}</dd></div>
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
      {decision.paymentStatus === "REVERSED" && <p>Payment reversed.</p>}
      {decision.paymentStatus === "SUCCESS" && decision.receiptIssued && decision.paymentId && <div className="flex flex-wrap items-center gap-2">
        <span>{decision.receiptNumber}</span>
        <Button type="button" variant="outline" disabled={busy} onClick={() => void perform(async () => {
          const result = await getPaymentReceiptUrl(decision.paymentId!);
          setReceipt(httpsLink(result.url));
        })}>Request receipt link</Button>
        {receipt && <a className="p-2 font-semibold text-primary underline" href={receipt} target="_blank" rel="noopener noreferrer">Open receipt</a>}
      </div>}
      {claim.status === "APPROVED" && decision.paymentStatus === "SUCCESS" && decision.paymentId && !decision.receiptIssued && canWrite &&
        <Button type="button" variant="outline" className="justify-self-start" disabled={busy} onClick={() => void perform(async () => {
          await retryTransferReceipt(claim.id);
          onChange(await getTransferClaim(claim.id));
        })}>Retry receipt only</Button>}
    </section>}
    {claim.status === "PENDING" && canWrite && <section className="grid gap-3 border-t pt-4">
      <div className="flex flex-wrap gap-2" aria-label="Review decision">
        <Button type="button" variant={mode === "confirm" ? "default" : "outline"} onClick={() => setMode("confirm")}>Confirm bank credit</Button>
        <Button type="button" variant={mode === "reject" ? "default" : "outline"} onClick={() => setMode("reject")}>Reject claim</Button>
      </div>
      <form key={mode} className="grid gap-3" onSubmit={decide} aria-busy={busy} onChange={(event) => {
        const target = event.target;
        if (target instanceof HTMLInputElement && ["amount", "reference", "date"].includes(target.name)) setAllocation(undefined);
      }}>
        {mode === "confirm" ? <>
          <p className="text-sm text-muted-foreground">Check the school’s bank statement before confirming. A screenshot is supporting evidence only.</p>
          <div className="grid gap-3 sm:grid-cols-2">
            <TransferField title="Actual credited amount (₦)"><Input name="amount" inputMode="decimal" required /></TransferField>
            <TransferField title="Bank transaction ID"><Input name="reference" minLength={4} maxLength={64} required /></TransferField>
            <TransferField title="Bank credit date and time (your local time)"><Input name="date" type="datetime-local" required /></TransferField>
          </div>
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
        <Button className="justify-self-start" type="submit" disabled={busy}>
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

  if (!mayRead) return <EmptyState title="Payment verification is restricted" body="Ask your school administrator for finance access." />;
  const text = search.trim().toLowerCase();
  const visible = data?.data.filter((claim) => [claim.studentName, claim.admissionNumber, claim.invoiceId, claim.referenceCode, claim.bankReference].some((value) => value?.toLowerCase().includes(text))) ?? [];
  const reload = () => setRevision((value) => value + 1);

  return <div className="grid gap-5">
    <PageHeader title="Payment verification" subtitle="Review parent bank transfer submissions against the school’s bank statement."
      actions={pending !== undefined && <span className="rounded-full bg-accent px-3 py-1 text-sm font-semibold">{pending} awaiting verification</span>} />
    <div className="grid min-w-0 gap-4 xl:grid-cols-[minmax(0,1fr)_minmax(0,1.25fr)] xl:items-start">
      <section className="grid min-w-0 gap-3 rounded-xl border bg-card p-4" aria-label="Transfer queue">
        <div className="grid gap-3 sm:grid-cols-2">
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
      {detail && detail.id === selected ? <Review key={detail.id + detail.status} claim={detail} canWrite={mayWrite} reload={reload}
        onChange={(claim) => { setDetail(claim); reload(); }} />
        : detailError ? <p role="alert" className="text-sm text-destructive">{detailError} <button type="button" className="underline" onClick={reload}>Retry</button></p>
        : selected && <p role="status">Loading transfer details…</p>}
    </div>
  </div>;
}
