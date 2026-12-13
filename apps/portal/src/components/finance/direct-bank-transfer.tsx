"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import {
  BANK_TRANSFER_LIMITS,
  formatKobo as money,
  submitBankTransferClaimSchema,
  type ParentBankTransferAvailabilityDto,
  type ParentBankTransferCheckoutDto,
  type ParentBankTransferClaimDto,
  type PortalInvoiceDto,
  type PortalPaymentOptionDto,
  type SupersededBankTransferCheckoutDto,
  type SchoolContactResponse,
} from "@school-kit/types";
import { TransferCheckout, TransferStatusCard, type TransferDraft, type TransferStatus } from "@school-kit/ui";
import { CheckoutBrand, PaymentMethods, PaymentMethodCard } from "./payment-methods";
import { ReceiptDownload } from "@/components/finance/receipt-download";
import { portalJson } from "@/lib/portal-api";

const button = "min-h-11 rounded-lg border bg-card px-3 py-2 text-sm font-semibold focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50";
const dateTime = (value: string) => new Date(value).toLocaleString("en-NG", { timeZone: "Africa/Lagos", dateStyle: "medium", timeStyle: "short" }) + " WAT";

const rejectReason = {
  NOT_RECEIVED: "The school could not find a matching credit.",
  AMOUNT_MISMATCH: "The transfer amount could not be matched.",
  WRONG_ACCOUNT: "The payment did not reach the expected account.",
  DUPLICATE: "The school already recorded this transfer.",
  UNREADABLE_PROOF: "The school could not read your proof of payment.",
  OTHER: "The school could not confirm this transfer.",
};

export function claimStatus(claim: Omit<ParentBankTransferClaimDto, "invoiceId" | "paymentId">, retry?: () => void, receipt?: React.ReactNode): TransferStatus {
  const shared = {
    amount: money(claim.confirmedKobo ?? claim.claimedKobo),
    reference: claim.bankReference ?? claim.id,
    submittedAt: dateTime(claim.submittedAt),
  };
  if (claim.status === "APPROVED") {
    return { ...shared, kind: "approved", receipt: <div className="grid gap-3 text-sm text-slate-600">
      {claim.confirmedKobo !== null && <p>Funds received by the school: {money(claim.confirmedKobo)}.</p>}
      {claim.appliedKobo !== null && <p>Applied to invoice: {money(claim.appliedKobo)}.</p>}
      {claim.confirmedKobo !== null && claim.appliedKobo !== null && claim.confirmedKobo > claim.appliedKobo
        && <p>The remaining funds are held by the school for review. Please do not send them again.</p>}
      {claim.receiptAvailable ? receipt ?? <p>The school issued a receipt. Download it from invoice payment history.</p>
        : <p>The payment is recorded. The receipt is not available yet.</p>}
    </div> };
  }
  if (claim.status === "REJECTED") return {
    ...shared, kind: "rejected", reason: claim.rejectNote || (claim.rejectReasonCode ? rejectReason[claim.rejectReasonCode] : rejectReason.OTHER),
    retry: claim.canResubmit ? retry : undefined,
  };
  return { ...shared, kind: "pending", proofQuarantined: claim.proofStatus === "QUARANTINED" };
}

export type GuardianPaymentSelection = { installmentId: string | null; amount: number; label: string };

export function GuardianDirectBankTransfer({ invoice, option, selection, onCloseSelection, onPaystack, onPending, payStarting = false }: {
  invoice: PortalInvoiceDto;
  option?: PortalPaymentOptionDto;
  selection?: GuardianPaymentSelection;
  onCloseSelection: () => void;
  onPaystack: (installmentId?: string) => void;
  onPending: (count: number) => void;
  /** A Paystack initiation is in flight: lock every method control. */
  payStarting?: boolean;
}) {
  const path = `/students/${encodeURIComponent(invoice.studentId)}/invoices/${encodeURIComponent(invoice.id)}/bank-transfer`;
  const [data, setData] = useState<ParentBankTransferAvailabilityDto>();
  const [checkout, setCheckout] = useState<ParentBankTransferCheckoutDto>();
  const [previous, setPrevious] = useState<SupersededBankTransferCheckoutDto>();
  const [resubmitting, setResubmitting] = useState<ParentBankTransferClaimDto>();
  const [schoolName, setSchoolName] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const starting = useRef(false);
  const gateway = useRef<HTMLDivElement>(null);
  const submission = useRef<{ signature: string; key: string } | undefined>(undefined);

  const refresh = useCallback(async (signal?: AbortSignal) => {
    const result = await portalJson<ParentBankTransferAvailabilityDto>(path, { cache: "no-store", signal });
    if (!signal?.aborted && result.ok) {
      setData(result.body);
      setCheckout((current) => current && current.id === result.body.supersededCheckout?.id
        ? { ...current, superseded: true, destination: null, destinationChangedSinceIssued: true } : current);
    }
  }, [path]);

  useEffect(() => {
    onPending(data?.claims.filter((claim) => claim.status === "PENDING").length ?? invoice.pendingBankTransferClaims ?? 0);
  }, [data, invoice.pendingBankTransferClaims, onPending]);

  useEffect(() => {
    const controller = new AbortController();
    void refresh(controller.signal);
    return () => controller.abort();
  }, [refresh]);

  useEffect(() => {
    if (!checkout || checkout.superseded) return;
    const controller = new AbortController();
    const timer = window.setInterval(() => { if (!document.hidden) void refresh(controller.signal); }, 30_000);
    return () => { window.clearInterval(timer); controller.abort(); };
  }, [checkout, refresh]);

  const start = useCallback(async (installmentId: string | null) => {
    if (starting.current) return;
    starting.current = true;
    setBusy(true);
    setError("");
    try {
      const [result, school] = await Promise.all([
        portalJson<ParentBankTransferCheckoutDto>(`${path}/checkouts`, {
          method: "POST", json: installmentId ? { installmentId } : {},
        }, (url) => { window.location.assign(url); }),
        portalJson<SchoolContactResponse>("/school"),
      ]);
      if (!result.ok) {
        setError(result.message);
        await refresh();
        return;
      }
      setSchoolName(school.ok ? school.body.name : "Your school");
      setCheckout(result.body);
      setPrevious(undefined);
      setResubmitting(undefined);
      submission.current = undefined;
    } finally {
      starting.current = false;
      setBusy(false);
    }
  }, [path, refresh]);

  // Checkout 2.0: no auto-start. Even when bank transfer is the only
  // method, the checkout is created only when the guardian explicitly
  // selects it below — opening method selection must not mint a checkout.

  async function correct(claim: ParentBankTransferClaimDto) {
    const school = await portalJson<SchoolContactResponse>("/school");
    setSchoolName(school.ok ? school.body.name : "Your school");
    submission.current = undefined;
    setCheckout(undefined);
    setPrevious(undefined);
    setResubmitting(claim);
  }

  function validate(draft: TransferDraft) {
    const fields = submitBankTransferClaimSchema.safeParse({
      amountKobo: draft.amountKobo, payerName: draft.payerName, transferredAt: draft.transferredAt,
      bankReference: draft.bankReference,
    });
    if (!fields.success) return "Check the amount, payer name, date and transaction reference.";
    const offset = Date.parse(draft.transferredAt) - Date.now();
    if (offset < -BANK_TRANSFER_LIMITS.transferredAtMaxAgeDays * 86_400_000 ||
        offset > BANK_TRANSFER_LIMITS.transferredAtMaxFutureMinutes * 60_000) {
      return "Enter the date and time of a transfer made within the last 90 days.";
    }
    return null;
  }

  async function submit(draft: TransferDraft) {
    const { proof, ...fields } = draft;
    const signature = JSON.stringify([fields, proof?.name, proof?.size, proof?.lastModified]);
    if (submission.current?.signature !== signature) submission.current = { signature, key: crypto.randomUUID() };
    const body = new FormData();
    for (const [name, value] of Object.entries(fields)) if (value) body.append(name, value);
    if (proof) body.append("proof", proof);
    if (previous || resubmitting?.paidToPreviousAccount) body.append("paidToPreviousAccount", "true");
    const endpoint = resubmitting
      ? `/bank-transfer/claims/${encodeURIComponent(resubmitting.id)}/resubmit`
      : `/bank-transfer/checkouts/${encodeURIComponent((previous ?? checkout)!.id)}/claims`;
    const result = await portalJson<ParentBankTransferClaimDto>(endpoint, {
      method: "POST", body, headers: { "Idempotency-Key": submission.current.key },
    }, (url) => { window.location.assign(url); });
    if (!result.ok) {
      if (result.code === "BANK_TRANSFER_DESTINATION_CHANGED") {
        setCheckout((current) => current && { ...current, superseded: true, destination: null, destinationChangedSinceIssued: true });
        await refresh();
      } else if (result.code === "BANK_TRANSFER_CHECKOUT_EXPIRED" || result.code === "BANK_TRANSFER_CLAIM_ALREADY_PENDING") await refresh();
      throw new Error(result.message);
    }
    setData((current) => current ? { ...current, claims: [result.body, ...current.claims.filter((c) => c.id !== result.body.id)] } : current);
    return claimStatus(result.body);
  }

  useEffect(() => {
    if (selection && !schoolName) {
      const controller = new AbortController();
      void portalJson<SchoolContactResponse>("/school", { signal: controller.signal }).then((result) => {
        if (!controller.signal.aborted && result.ok) setSchoolName(result.body.name);
      });
      return () => controller.abort();
    }
  }, [selection, schoolName]);

  useEffect(() => {
    if (selection) gateway.current?.focus();
  }, [selection, checkout]);

  function choosePaystack() {
    // Keep the selection open while initiation runs: closing it would
    // re-enable the invoice buttons mid-flight (duplicate sessions), and an
    // initiation failure must land back on this choice, not a bare invoice.
    onPaystack(selection?.installmentId ?? undefined);
  }

  if (selection && !checkout && !previous && !resubmitting) return <div ref={gateway} tabIndex={-1} className="grid gap-3" data-payment-checkout>
    <PaymentMethods school={schoolName} amount={money(selection.amount)} reference={`${invoice.term.name} · ${selection.label}`}>
      {option?.methods.paystack.available && <PaymentMethodCard method="paystack" disabled={busy || payStarting} onClick={choosePaystack} />}
      {option?.methods.bankTransfer.available
        && <PaymentMethodCard method="transfer" disabled={busy || payStarting} onClick={() => void start(selection.installmentId)} />}
      {!option?.methods.paystack.available && !option?.methods.bankTransfer.available
        && <p className="text-sm text-slate-600">No payment method is available online. Contact the school to pay this invoice.</p>}
      {(busy || payStarting) && <p role="status" className="text-sm text-slate-600">Starting your payment…</p>}
      {error && <p role="alert" className="text-sm">{error}</p>}
    </PaymentMethods>
    <button type="button" className={button} disabled={busy || payStarting} onClick={onCloseSelection}>Back to invoice</button>
  </div>;

  if (!data || (!data.available && !data.claims.length && !data.supersededCheckout)) return null;
  async function reportPrevious(target: SupersededBankTransferCheckoutDto) {
    setCheckout(undefined);
    setResubmitting(undefined);
    submission.current = undefined;
    setPrevious(target);
    const school = await portalJson<SchoolContactResponse>("/school");
    setSchoolName(school.ok ? school.body.name : "Your school");
  }

  if (checkout || resubmitting || previous) {
    const stale = checkout?.destinationChangedSinceIssued
      ? "The school’s bank details changed. Do not send a transfer to the previous account."
      : checkout && Date.parse(checkout.expiresAt) <= Date.now() ? "This checkout expired. Close it and start a new checkout." : undefined;
    const wholePayable = data.targets.find((target) => target.installmentId === null)?.payableKobo;
    return <section ref={gateway} tabIndex={-1} aria-label="Direct bank transfer checkout" data-payment-checkout className="grid gap-3">
      <button type="button" className={button} onClick={() => { setCheckout(undefined); setResubmitting(undefined); setPrevious(undefined); onCloseSelection(); void refresh(); }}>
        Back to invoice
      </button>
      {checkout?.superseded && data.supersededCheckout && <button type="button" className={button}
        onClick={() => void reportPrevious(data.supersededCheckout!)}>Report a transfer already sent to the previous account</button>}
      <TransferCheckout key={checkout?.id ?? resubmitting?.id ?? previous?.id} previousReference={previous?.referenceCode} brand={<CheckoutBrand />}
        schoolName={schoolName} invoiceReference={invoice.term.name}
        instalmentReference={data.targets.find((target) => target.installmentId && target.installmentId === (checkout?.installmentId ?? resubmitting?.installmentId))?.label}
        outstanding={wholePayable !== undefined ? money(wholePayable) : undefined}
        payable={money(checkout?.currentPayableKobo ?? 0)} transferReference={checkout?.referenceCode ?? ""}
        destination={checkout?.destination} stale={stale} expires={checkout && dateTime(checkout.expiresAt)}
        notice={checkout?.amountChangedSinceIssued ? "The amount due has changed since this checkout was issued. Check the updated amount above and report only what you transferred." : undefined}
        proof={{ types: BANK_TRANSFER_LIMITS.proofMimeTypes, maxBytes: BANK_TRANSFER_LIMITS.proofMaxBytes, description: "PNG, JPEG or PDF, up to 5 MiB." }}
        amountLimitKobo="100000000000" validate={validate} onSubmit={submit} />
    </section>;
  }

  const superseded = new Set(data.claims.map((claim) => claim.resubmissionOf));
  return <section id={`bank-transfer-${invoice.id}`} className="grid scroll-mt-4 gap-3 border-t pt-3" aria-label="Direct bank transfers">
    <div className="flex flex-wrap gap-2">
      {/* No standalone transfer buttons here: entry is always the explicit
          method selection above, driven by payment-options. This section
          only reports existing claims / superseded checkouts. */}
      {data.available && data.supersededCheckout && <button type="button" className={button}
        onClick={() => void reportPrevious(data.supersededCheckout!)}>Report a transfer already sent to the previous account</button>}
      {data.claims.length > 0 && <button type="button" className={button} onClick={() => window.location.reload()}>Refresh invoice and transfer status</button>}
    </div>
    {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
    {data.claims.map((claim) => <TransferStatusCard key={claim.id}
      status={claimStatus(
        claim,
        superseded.has(claim.id) ? undefined : () => void correct(claim),
        claim.status === "APPROVED" && claim.receiptAvailable && claim.paymentId
          ? invoice.receipts?.some((receipt) => receipt.paymentId === claim.paymentId && receipt.receiptAvailable)
            ? <a className="rounded-lg bg-[#0E5C43] px-4 py-3 text-sm font-semibold text-white hover:bg-[#094A35]" href={`#receipt-${claim.paymentId}`}>View receipt in payment history</a>
            : !invoice.receipts && claim.installmentId === null
              ? <ReceiptDownload prominent path={`/api/portal/students/${encodeURIComponent(invoice.studentId)}/payments/${encodeURIComponent(claim.paymentId)}/receipt.pdf`} />
              : undefined
          : undefined,
      )} />)}
  </section>;
}
