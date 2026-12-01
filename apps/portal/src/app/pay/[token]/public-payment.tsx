"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import {
  BANK_TRANSFER_LIMITS, createBankTransferCheckoutSchema, formatKobo, submitBankTransferClaimSchema,
  type PublicBankTransferCheckoutDto, type PublicBankTransferClaimDto, type PublicPaymentPageDto,
  type SupersededBankTransferCheckoutDto,
} from "@school-kit/types";
import { TransferCheckout, TransferStatusCard, type TransferDraft } from "@school-kit/ui";
import { claimStatus } from "@/components/finance/direct-bank-transfer";
import { CheckoutBrand, PaymentMethods, PaymentMethodCard } from "@/components/finance/payment-methods";
import { ReceiptDownload } from "@/components/finance/receipt-download";

const base = "/api/public-pay";
const button = "min-h-11 rounded-lg border bg-card px-3 py-2 text-sm font-semibold disabled:opacity-50";

class PublicPaymentError extends Error {
  constructor(readonly status: number, readonly code?: string, message?: string) {
    super(status === 410 && code === "PAYMENT_LINK_EXPIRED" ? "This payment link has expired or been revoked. Ask the school for a new link."
      : status === 404 ? "This payment link or submission could not be found."
      : status === 429 ? "Too many requests. Wait before trying again, or contact the school."
      : message || "Could not complete the request. Try again.");
  }
}

async function request<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch(url, {
    ...init, credentials: "omit", cache: "no-store", referrerPolicy: "no-referrer", redirect: "error",
  });
  const body = await response.json().catch(() => null);
  if (!response.ok) throw new PublicPaymentError(response.status, body?.error?.code, body?.error?.message);
  return body as T;
}

function paystackUrl(value: string | null) {
  if (!value) return;
  try {
    const url = new URL(value);
    if (url.protocol === "https:" && ["paystack.com", "checkout.paystack.com"].includes(url.hostname) && !url.username && !url.password) return url.href;
  } catch { /* Unusable method URL. */ }
}

export function PublicPayment({ token }: { token: string }) {
  const endpoint = `${base}/${encodeURIComponent(token)}`;
  const [page, setPage] = useState<PublicPaymentPageDto>();
  const [checkout, setCheckout] = useState<PublicBankTransferCheckoutDto>();
  const [prior, setPrior] = useState<SupersededBankTransferCheckoutDto>();
  const [correction, setCorrection] = useState<PublicBankTransferClaimDto>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const active = useRef(false);
  const terminal = useRef(false);
  const submission = useRef<{ signature: string; key: string } | undefined>(undefined);

  const fail = useCallback((cause: unknown) => {
    if (cause instanceof PublicPaymentError && (cause.code === "PAYMENT_LINK_EXPIRED" || cause.status === 404)) {
      terminal.current = true;
      setPage(undefined);
      setCheckout(undefined);
      setPrior(undefined);
      setCorrection(undefined);
    }
    setError(cause instanceof PublicPaymentError ? cause.message : "Could not reach SchoolKit. Try again.");
  }, []);

  const load = useCallback(async (signal?: AbortSignal) => {
    setError("");
    try {
      const data = await request<PublicPaymentPageDto>(endpoint, { signal });
      if (!signal?.aborted) {
        terminal.current = false;
        setPage(data);
        setCheckout((current) => current && current.id === data.supersededCheckout?.id
          ? { ...current, superseded: true, destination: null } : current);
      }
    } catch (cause) {
      if (!signal?.aborted) fail(cause);
    }
  }, [endpoint, fail]);

  useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal);
    return () => controller.abort();
  }, [load]);

  useEffect(() => {
    if (!checkout || checkout.superseded) return;
    const controller = new AbortController();
    const timer = window.setInterval(() => { if (!document.hidden) void load(controller.signal); }, 30_000);
    return () => { window.clearInterval(timer); controller.abort(); };
  }, [checkout, load]);

  function reset() {
    setCheckout(undefined);
    setPrior(undefined);
    setCorrection(undefined);
    submission.current = undefined;
  }

  async function start(installmentId: string | null) {
    if (active.current) return;
    active.current = true;
    setBusy(true);
    setError("");
    try {
      const body = createBankTransferCheckoutSchema.parse(installmentId ? { installmentId } : {});
      const result = await request<PublicBankTransferCheckoutDto>(endpoint + "/bank-transfer/checkout", {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
      });
      reset();
      setCheckout(result);
    } catch (cause) {
      fail(cause);
    } finally {
      active.current = false;
      setBusy(false);
    }
  }

  function reportPrevious(target: SupersededBankTransferCheckoutDto) {
    reset();
    setPrior(target);
  }

  function validate({ proof: _proof, ...fields }: TransferDraft) {
    if (!submitBankTransferClaimSchema.safeParse(fields).success) return "Check the amount, payer name, transfer date and reference.";
    const offset = Date.parse(fields.transferredAt) - Date.now();
    if (offset < -BANK_TRANSFER_LIMITS.transferredAtMaxAgeDays * 86_400_000 ||
        offset > BANK_TRANSFER_LIMITS.transferredAtMaxFutureMinutes * 60_000) return "Enter the date and time of a transfer made within the last 90 days.";
    return null;
  }

  function status(claim: PublicBankTransferClaimDto) {
    return claimStatus(claim, () => { reset(); setCorrection(claim); }, <ReceiptDownload publicLink prominent
      path={`${endpoint}/claims/${encodeURIComponent(claim.id)}/receipt.pdf`} />);
  }

  async function submit({ proof, ...fields }: TransferDraft) {
    const body = new FormData();
    for (const [name, value] of Object.entries(fields)) if (value) body.append(name, value);
    if (proof) body.append("proof", proof);
    if (prior || correction?.paidToPreviousAccount) body.append("paidToPreviousAccount", "true");
    const signature = JSON.stringify([fields, proof?.name, proof?.size, proof?.lastModified]);
    if (submission.current?.signature !== signature) submission.current = { signature, key: crypto.randomUUID() };
    const path = correction ? `claims/${encodeURIComponent(correction.id)}/resubmit`
      : `checkouts/${encodeURIComponent((prior ?? checkout)!.id)}/claims`;
    try {
      const claim = await request<PublicBankTransferClaimDto>(`${endpoint}/bank-transfer/${path}`, {
        method: "POST", headers: { "Idempotency-Key": submission.current.key }, body,
      });
      setPage((current) => current && { ...current, claims: [claim, ...current.claims.filter((row) => row.id !== claim.id)] });
      return status(claim);
    } catch (cause) {
      if (cause instanceof PublicPaymentError && cause.code === "BANK_TRANSFER_DESTINATION_CHANGED") {
        setCheckout((current) => current && { ...current, superseded: true, destination: null });
        await load();
      } else if (cause instanceof PublicPaymentError && cause.code === "PAYMENT_LINK_EXPIRED") {
        fail(cause);
      }
      throw new Error(cause instanceof PublicPaymentError ? cause.message : "Could not reach SchoolKit. Retry this submission.");
    }
  }

  const paystack = page?.methods.paystack.available ? paystackUrl(page.methods.paystack.url) : undefined;
  const expired = checkout && Date.parse(checkout.expiresAt) <= Date.now();
  const supersededIds = new Set(page?.claims.map((claim) => claim.resubmissionOf));

  return <main className="mx-auto grid min-h-screen w-full max-w-[1024px] content-start gap-5 px-4 py-6 sm:px-8 sm:py-12">
    {!page && <div className="rounded-xl border border-slate-200 bg-white p-5"><CheckoutBrand /></div>}
    {error && <div role="alert" className="rounded-2xl border border-slate-200 bg-white p-6 text-center text-sm text-slate-700"><h2 className="mb-2 text-lg font-semibold text-[#13262E]">{terminal.current ? "Payment link unavailable" : "Unable to complete request"}</h2>{error}</div>}
    {!page && !error && <p role="status">Loading payment details…</p>}
    {!page && error && !terminal.current && <button type="button" className={button} onClick={() => void load()}>Try again</button>}
    {page && (checkout || prior || correction ? <>
      <div className="flex flex-wrap gap-2">
        <button type="button" className={button} onClick={() => { reset(); void load(); }}>Back to payment</button>
        {checkout?.superseded && page.supersededCheckout && <button className={button} type="button"
          onClick={() => reportPrevious(page.supersededCheckout!)}>Report a transfer already sent to the previous account</button>}
      </div>
      <TransferCheckout key={checkout?.id ?? prior?.id ?? correction?.id} brand={<CheckoutBrand />}
        schoolName={page.schoolName} instalmentReference={page.targets.find((target) => target.installmentId === checkout?.installmentId)?.label}
        destination={checkout?.destination} previousReference={prior?.referenceCode}
        payable={formatKobo(checkout?.currentPayableKobo ?? 0)} transferReference={checkout?.referenceCode ?? ""}
        stale={checkout?.superseded || checkout?.destinationChangedSinceIssued
          ? "The school’s bank details changed. Do not send a transfer to the previous account."
          : expired ? "This checkout expired. Return to payment to start again." : undefined}
        notice={checkout?.amountChangedSinceIssued ? "The amount due changed. Report only what you already transferred." : undefined}
        proof={{ types: BANK_TRANSFER_LIMITS.proofMimeTypes, maxBytes: BANK_TRANSFER_LIMITS.proofMaxBytes, description: "PNG, JPEG or PDF, up to 5 MiB." }}
        amountLimitKobo="100000000000" validate={validate} onSubmit={submit} />
    </> : <>
      <header className="grid gap-1 px-1">
        <h1 className="text-base font-semibold tracking-tight">School payment</h1>
        <p>{page.studentDisplayName}{page.termLabel && ` · ${page.termLabel}`}</p>
        <p className="text-sm text-muted-foreground">Link expires {new Date(page.expiresAt).toLocaleString("en-NG", { dateStyle: "medium", timeStyle: "short", timeZone: "Africa/Lagos" })} WAT.</p>
      </header>
      <section aria-label="Payment options" className="grid gap-3">
        {page.invoiceState === "PAID" && <p>This invoice is fully paid.</p>}
        {page.invoiceState === "CLOSED" && <p>This invoice is closed.</p>}
        {page.invoiceState === "PAYABLE" && <>
          <PaymentMethods school={page.schoolName}
            amount={formatKobo((page.targets.find((target) => target.installmentId === null) ?? page.targets[0])?.payableKobo ?? 0)}
            reference={page.termLabel ?? undefined}>
            {paystack && <PaymentMethodCard method="paystack" href={paystack} />}
            {page.targets.map((target) => page.methods.bankTransfer.available && target.payableKobo > 0
              && <PaymentMethodCard key={target.installmentId ?? "whole"} method="transfer" disabled={busy}
                label={`Direct bank transfer · ${target.label}`}
                onClick={() => void start(target.installmentId)} />)}
          </PaymentMethods>
          {!paystack && !page.methods.bankTransfer.available && <p>No payment method is available. Contact the school for help.</p>}
        </>}
        {page.methods.bankTransfer.available && page.supersededCheckout && <button type="button" className={button}
          onClick={() => reportPrevious(page.supersededCheckout!)}>Report a transfer already sent to the previous account</button>}
      </section>
      {page.claims.length > 0 && <button type="button" className={button} onClick={() => void load()}>Refresh payment status</button>}
      {page.claims.map((claim) => <TransferStatusCard key={claim.id} status={supersededIds.has(claim.id)
        ? claimStatus(claim) : status(claim)} />)}
    </>)}
  </main>;
}
