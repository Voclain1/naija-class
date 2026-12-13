"use client";

// Public checkout for a capability link (/pay/[token], and
// /parents/pay/[token] on a school's own address).
//
// Checkout 2.0: the payer explicitly selects a backend-available method and
// continues. Paystack starts on demand (POST /online) only from that action
// — never on page load, and the legacy methods.paystack.url is never used.
// Direct bank transfer keeps its existing checkout/claim flow unchanged.

import { useCallback, useEffect, useRef, useState } from "react";
import {
  BANK_TRANSFER_LIMITS, createBankTransferCheckoutSchema, formatKobo, submitBankTransferClaimSchema,
  type PublicBankTransferCheckoutDto, type PublicBankTransferClaimDto, type PublicOnlinePaymentDto,
  type PublicPaymentPageDto, type SupersededBankTransferCheckoutDto,
} from "@school-kit/types";
import { TransferCheckout, TransferStatusCard, type TransferDraft } from "@school-kit/ui";
import { claimStatus } from "@/components/finance/direct-bank-transfer";
import { CheckoutBrand } from "@/components/finance/payment-methods";
import { ReceiptDownload } from "@/components/finance/receipt-download";
import {
  InFlightGuard, PublicCheckoutError, availableMethods, clearCheckoutSession, clearInitiation,
  createPublicCheckoutClient, onlineOutcome, parsePartialAmountKobo,
  readInitiation, readReturnState, redirectTarget, requestIdForAction, saveReturnState,
  sessionStorageOrNull,
} from "@/lib/public-checkout";
import {
  CheckoutCard, CheckoutShell, OnlineOutcomeCard, SelectableMethodCard, primaryButton,
  secondaryButton, useOnlineVerification,
} from "../checkout-ui";

const base = "/api/public-pay";

class PublicPaymentError extends Error {
  constructor(readonly status: number, readonly code?: string, message?: string) {
    super(status === 410 && code === "PAYMENT_LINK_EXPIRED" ? "This payment link has expired or been revoked. Ask the school for a new link. If you already paid, do not pay again — the school can still reconcile that payment."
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

type Method = "paystack" | "transfer";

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

  // Online (Paystack) selection state. Nothing is pre-selected: the payer
  // chooses a method, then explicitly continues.
  const [method, setMethod] = useState<Method | null>(null);
  const [selectedInstallmentId, setSelectedInstallmentId] = useState<string | null | undefined>(undefined);
  const [amountMode, setAmountMode] = useState<"full" | "partial">("full");
  const [partialInput, setPartialInput] = useState("");
  const [amountError, setAmountError] = useState("");
  const [onlineBusy, setOnlineBusy] = useState(false);
  const [onlineError, setOnlineError] = useState("");
  const [onlineDto, setOnlineDto] = useState<PublicOnlinePaymentDto>();
  const [attemptId, setAttemptId] = useState<string | null>(null);
  const [resumeAttemptId, setResumeAttemptId] = useState<string | null>(null);
  const [hasPendingInitiation, setHasPendingInitiation] = useState(false);
  const onlineGuard = useRef(new InFlightGuard());
  const finishedAttempt = useRef<string | null>(null);

  const verification = useOnlineVerification(token, attemptId);
  const displayDto = verification.dto ?? onlineDto;

  const fail = useCallback((cause: unknown) => {
    if (
      (cause instanceof PublicPaymentError || cause instanceof PublicCheckoutError) &&
      (cause.code === "PAYMENT_LINK_EXPIRED" || cause.status === 404 || cause.status === 410)
    ) {
      terminal.current = true;
      setPage(undefined);
      setCheckout(undefined);
      setPrior(undefined);
      setCorrection(undefined);
    }
    setError(
      cause instanceof PublicPaymentError || cause instanceof PublicCheckoutError
        ? cause.message
        : "Could not reach SchoolKit. Try again.",
    );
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

  // A same-tab return pairing for THIS link means an online payment may
  // already be in flight (e.g. the payer reopened the original link).
  // Offer an explicit status check; never verify or redirect unprompted.
  useEffect(() => {
    const storage = sessionStorageOrNull();
    const saved = readReturnState(storage);
    if (saved && saved.token === token) setResumeAttemptId(saved.attemptId);
    const initiation = readInitiation(storage);
    if (initiation && initiation.token === token) setHasPendingInitiation(true);
  }, [token]);

  // Once verification reaches a terminal outcome, the pairing has done its
  // job: clear it and refresh the page figures from the API.
  useEffect(() => {
    const dto = verification.dto;
    if (!dto || !onlineOutcome(dto).terminal || finishedAttempt.current === dto.attemptId) return;
    finishedAttempt.current = dto.attemptId;
    clearCheckoutSession(sessionStorageOrNull());
    setResumeAttemptId(null);
    setHasPendingInitiation(false);
    void load();
  }, [verification.dto, load]);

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

  const methods = page ? availableMethods(page) : { paystack: false, bankTransfer: false, neither: true };
  const payableTargets = page?.targets.filter((target) => target.payableKobo > 0) ?? [];
  const selectedTarget =
    payableTargets.find((target) => target.installmentId === selectedInstallmentId) ??
    payableTargets.find((target) => target.installmentId === null) ??
    payableTargets[0];
  const expired = checkout && Date.parse(checkout.expiresAt) <= Date.now();
  const supersededIds = new Set(page?.claims.map((claim) => claim.resubmissionOf));
  const partial = selectedTarget ? parsePartialAmountKobo(partialInput, selectedTarget.payableKobo) : null;
  const amountToPayKobo =
    amountMode === "partial" && partial && partial.ok
      ? (partial.amountKobo ?? selectedTarget?.payableKobo)
      : selectedTarget?.payableKobo;

  async function continueWithPaystack() {
    if (!selectedTarget) return;
    let amountKobo: number | undefined;
    if (amountMode === "partial") {
      const parsed = parsePartialAmountKobo(partialInput, selectedTarget.payableKobo);
      if (!parsed.ok) {
        setAmountError(parsed.error);
        return;
      }
      amountKobo = parsed.amountKobo;
    }
    setAmountError("");
    // Duplicate clicks (and double-taps) run the initiation at most once.
    await onlineGuard.current.run(async () => {
      setOnlineBusy(true);
      setOnlineError("");
      const storage = sessionStorageOrNull();
      // Stable per action: a timeout/reload retry replays, never duplicates.
      const requestId = requestIdForAction(storage, {
        token,
        installmentId: selectedTarget.installmentId,
        amountKobo: amountKobo ?? null,
      });
      try {
        const dto = await createPublicCheckoutClient().startOnline(token, {
          requestId,
          installmentId: selectedTarget.installmentId ?? undefined,
          amountKobo,
          returnOrigin: window.location.origin,
        });
        setOnlineDto(dto);
        if (onlineOutcome(dto).terminal) {
          clearCheckoutSession(storage);
          setResumeAttemptId(null);
          setHasPendingInitiation(false);
          void load();
          return;
        }
        // Pending: keep the token + attempt pairing for the return page.
        saveReturnState(storage, { token, attemptId: dto.attemptId });
        setResumeAttemptId(dto.attemptId);
        const target = redirectTarget(dto);
        if (target) {
          clearInitiation(storage);
          // Same tab, only to the Paystack URL from this explicit initiation.
          window.location.assign(target);
          return;
        }
        // No redirect yet: initialisation is in flight or uncertain. Keep
        // the requestId so "continue" safely replays, and verify by attempt.
        setHasPendingInitiation(true);
        setAttemptId(dto.attemptId);
      } catch (cause) {
        if (cause instanceof PublicCheckoutError && cause.kind === "expired") {
          fail(cause);
        } else if (cause instanceof PublicCheckoutError && cause.kind === "invalid") {
          clearInitiation(storage);
          setOnlineError(cause.message);
        } else if (cause instanceof PublicCheckoutError && cause.kind === "conflict") {
          // Stale balance / disabled method / another pending attempt:
          // refresh the API figures before the payer decides anything.
          setOnlineError(cause.message);
          void load();
        } else {
          setOnlineError(
            cause instanceof PublicCheckoutError
              ? cause.message
              : "Could not reach SchoolKit. Retrying is safe and will not create a second payment.",
          );
        }
      } finally {
        setOnlineBusy(false);
      }
    });
  }

  function continueWithSelectedMethod() {
    if (!selectedTarget || !method) return;
    if (method === "transfer") void start(selectedTarget.installmentId);
    else void continueWithPaystack();
  }

  if (page && (checkout || prior || correction)) {
    return (
      <CheckoutShell>
        <div className="flex flex-wrap gap-2">
          <button type="button" className={secondaryButton} onClick={() => { reset(); void load(); }}>Back to payment</button>
          {checkout?.superseded && page.supersededCheckout && <button className={secondaryButton} type="button"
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
      </CheckoutShell>
    );
  }

  return (
    <CheckoutShell>
      <CheckoutCard>
        {!page && !error && <p role="status" className="text-sm text-slate-600">Loading payment details…</p>}
        {error && (
          <div role="alert" className="grid gap-3 text-center">
            <h1 className="text-lg font-semibold">{terminal.current ? "Payment link unavailable" : "Unable to complete request"}</h1>
            <p className="text-sm leading-relaxed text-slate-600">{error}</p>
            {!terminal.current && (
              <button type="button" className={secondaryButton} onClick={() => void load()}>Try again</button>
            )}
          </div>
        )}

        {page && (
          <>
            <header className="grid gap-1">
              <p className="text-xs font-semibold uppercase tracking-wider text-slate-500">School payment</p>
              <h1 className="text-2xl font-semibold tracking-tight">{page.schoolName}</h1>
              <p className="text-sm text-slate-600">
                {page.studentDisplayName}
                {page.termLabel ? ` · ${page.termLabel}` : ""}
              </p>
              <p className="text-xs text-slate-500">
                This link expires{" "}
                {new Date(page.expiresAt).toLocaleString("en-NG", { dateStyle: "medium", timeStyle: "short", timeZone: "Africa/Lagos" })}{" "}
                WAT.
              </p>
            </header>

            {displayDto && (
              <div className="rounded-xl border border-slate-200 p-4">
                <OnlineOutcomeCard
                  dto={displayDto}
                  token={token}
                  checking={verification.checking}
                  onCheckAgain={attemptId ? verification.checkAgain : undefined}
                  onDone={() => {
                    clearCheckoutSession(sessionStorageOrNull());
                    setAttemptId(null);
                    setOnlineDto(undefined);
                    setResumeAttemptId(null);
                    setHasPendingInitiation(false);
                  }}
                >
                  {displayDto.status === "PENDING" && !redirectTarget(displayDto) && (
                    <div className="grid gap-2">
                      <p className="text-sm leading-relaxed text-slate-600">
                        Your Paystack payment is still being set up, so there is nothing to pay yet. Checking the
                        status is safe. If it stays pending, continuing again resumes the same payment — it will
                        not create a second one.
                      </p>
                      <button
                        type="button"
                        className={secondaryButton}
                        disabled={onlineBusy}
                        onClick={() => void continueWithPaystack()}
                      >
                        {onlineBusy ? "Continuing…" : "Continue this payment"}
                      </button>
                    </div>
                  )}
                  {verification.error && (
                    <p role="alert" className="text-sm leading-relaxed text-slate-600">{verification.error.message}</p>
                  )}
                  {verification.pollsExhausted && displayDto.status === "PENDING" && (
                    <p className="text-sm leading-relaxed text-slate-600">
                      Still confirming. You can check again, or contact the school — please do not pay again until
                      this payment is confirmed or the school advises you.
                    </p>
                  )}
                </OnlineOutcomeCard>
              </div>
            )}

            {!displayDto && resumeAttemptId && (
              <div className="grid gap-3 rounded-xl border border-slate-200 bg-[#F7F8F7] p-4" role="status">
                <p className="text-sm leading-relaxed text-slate-600">
                  An online payment from this link may already be in progress in this tab. Check its status before
                  paying again.
                </p>
                <button type="button" className={secondaryButton} onClick={() => setAttemptId(resumeAttemptId)}>
                  Check payment status
                </button>
              </div>
            )}

            {page.invoiceState === "PAID" && (
              <p className="rounded-xl bg-[#E8F3ED] p-4 text-sm font-medium text-[#0E5C43]" role="status">
                This invoice is fully paid. Nothing more is due on this link.
              </p>
            )}
            {page.invoiceState === "CLOSED" && (
              <p className="rounded-xl bg-[#F7F8F7] p-4 text-sm text-slate-600" role="status">
                This invoice is closed and cannot be paid through this link. Contact the school if you believe a
                balance is still due.
              </p>
            )}

            {page.invoiceState === "PAYABLE" && selectedTarget && (
              <>
                <section aria-label="Amount outstanding" className="grid gap-3 rounded-xl bg-[#F7F8F7] p-4">
                  <div className="flex items-baseline justify-between gap-4">
                    <span className="text-sm text-slate-600">
                      Outstanding{payableTargets.length > 1 ? ` · ${selectedTarget.label}` : ""}
                    </span>
                    <span className="text-2xl font-semibold tabular-nums tracking-tight">
                      {formatKobo(selectedTarget.payableKobo)}
                    </span>
                  </div>
                  {payableTargets.length > 1 && (
                    <fieldset className="grid gap-2">
                      <legend className="text-sm font-medium">What are you paying?</legend>
                      {payableTargets.map((target) => (
                        <label
                          key={target.installmentId ?? "whole"}
                          className={`flex min-h-11 cursor-pointer items-center justify-between gap-3 rounded-lg border bg-white px-3 py-2 text-sm ${
                            target.installmentId === selectedTarget.installmentId
                              ? "border-[#0E5C43] ring-1 ring-[#0E5C43]"
                              : "border-slate-200"
                          }`}
                        >
                          <span className="flex items-center gap-2">
                            <input
                              type="radio"
                              name="payment-target"
                              checked={target.installmentId === selectedTarget.installmentId}
                              onChange={() => {
                                setSelectedInstallmentId(target.installmentId);
                                setAmountError("");
                              }}
                              className="size-4 accent-[#0E5C43]"
                            />
                            {target.label}
                          </span>
                          <span className="font-semibold tabular-nums">{formatKobo(target.payableKobo)}</span>
                        </label>
                      ))}
                    </fieldset>
                  )}
                </section>

                {methods.neither ? (
                  <div className="grid gap-2 rounded-xl border border-slate-200 p-4" role="status">
                    <h2 className="text-base font-semibold">No payment method is available</h2>
                    <p className="text-sm leading-relaxed text-slate-600">
                      {page.schoolName} has not enabled online payment or direct bank transfer for this link yet.
                      Please contact the school for how to pay — do not send money to any account you were not
                      given by the school through this page.
                    </p>
                  </div>
                ) : (
                  <section aria-label="Payment options" className="grid gap-3">
                    <h2 className="text-base font-semibold">Choose how to pay</h2>
                    {methods.paystack && (
                      <SelectableMethodCard
                        method="paystack"
                        title="Pay online with Paystack"
                        description="Card, bank transfer or USSD on Paystack’s secure payment page."
                        selected={method === "paystack"}
                        disabled={onlineBusy || busy}
                        onSelect={() => setMethod("paystack")}
                      />
                    )}
                    {methods.bankTransfer && (
                      <SelectableMethodCard
                        method="transfer"
                        title="Direct bank transfer"
                        description="Transfer to the school’s own account, then tell us about it here for verification."
                        selected={method === "transfer"}
                        disabled={onlineBusy || busy}
                        onSelect={() => setMethod("transfer")}
                      />
                    )}

                    {method === "paystack" && (
                      <fieldset className="grid gap-2 rounded-xl border border-slate-200 p-4">
                        <legend className="px-1 text-sm font-medium">Amount to pay</legend>
                        <label className="flex min-h-11 cursor-pointer items-center justify-between gap-3 text-sm">
                          <span className="flex items-center gap-2">
                            <input
                              type="radio"
                              name="amount-mode"
                              checked={amountMode === "full"}
                              onChange={() => {
                                setAmountMode("full");
                                setAmountError("");
                              }}
                              className="size-4 accent-[#0E5C43]"
                            />
                            Full outstanding amount
                          </span>
                          <span className="font-semibold tabular-nums">{formatKobo(selectedTarget.payableKobo)}</span>
                        </label>
                        <label className="flex min-h-11 cursor-pointer items-center gap-2 text-sm">
                          <input
                            type="radio"
                            name="amount-mode"
                            checked={amountMode === "partial"}
                            onChange={() => setAmountMode("partial")}
                            className="size-4 accent-[#0E5C43]"
                          />
                          Pay part of it now
                        </label>
                        {amountMode === "partial" && (
                          <div className="grid gap-1.5">
                            <label htmlFor="partial-amount" className="text-sm text-slate-600">
                              Amount in naira
                            </label>
                            <div className="flex items-center gap-2 rounded-lg border border-slate-300 px-3 focus-within:border-[#0E5C43] focus-within:ring-1 focus-within:ring-[#0E5C43]">
                              <span aria-hidden="true" className="text-slate-500">₦</span>
                              <input
                                id="partial-amount"
                                inputMode="decimal"
                                autoComplete="off"
                                placeholder="0.00"
                                value={partialInput}
                                onChange={(event) => {
                                  setPartialInput(event.target.value);
                                  setAmountError("");
                                }}
                                aria-invalid={amountError ? true : undefined}
                                aria-describedby={amountError ? "partial-amount-error" : undefined}
                                className="min-h-11 w-full bg-transparent text-base tabular-nums outline-none"
                              />
                            </div>
                            {amountError && (
                              <p id="partial-amount-error" role="alert" className="text-sm text-red-700">
                                {amountError}
                              </p>
                            )}
                            <p className="text-xs leading-relaxed text-slate-500">
                              The rest stays outstanding on the invoice. The school will see this as a part payment.
                            </p>
                          </div>
                        )}
                        <p className="text-xs leading-relaxed text-slate-500">
                          Continuing takes you to Paystack’s secure page in this tab to finish paying. You will be
                          brought back here afterwards so we can confirm the payment with Paystack.
                        </p>
                      </fieldset>
                    )}

                    {method === "transfer" && (
                      <p className="rounded-xl border border-slate-200 p-4 text-sm leading-relaxed text-slate-600">
                        Continuing shows the school’s bank account details and a payment reference. Transfer{" "}
                        {formatKobo(selectedTarget.payableKobo)} (or part of it), then submit the transfer details
                        here — with proof if you have it — for the school to verify. Only pay to the account shown
                        on the next screen.
                      </p>
                    )}

                    {hasPendingInitiation && method === "paystack" && !displayDto && (
                      <p className="text-sm leading-relaxed text-slate-600" role="status">
                        A previous attempt to start this payment may not have finished. Continuing safely resumes
                        that same payment instead of creating a second one.
                      </p>
                    )}
                    {onlineError && (
                      <p role="alert" className="rounded-xl bg-amber-50 p-4 text-sm leading-relaxed text-amber-900">
                        {onlineError}
                      </p>
                    )}

                    <button
                      type="button"
                      className={primaryButton}
                      disabled={!method || onlineBusy || busy}
                      onClick={continueWithSelectedMethod}
                    >
                      {onlineBusy
                        ? "Starting secure payment…"
                        : busy
                          ? "Preparing bank transfer…"
                          : method === "paystack"
                            ? `Continue to Paystack${amountToPayKobo !== undefined ? ` · ${formatKobo(amountToPayKobo)}` : ""}`
                            : method === "transfer"
                              ? "Continue with bank transfer"
                              : "Select a payment method to continue"}
                    </button>
                    <p className="flex items-center justify-center gap-1.5 text-center text-xs text-slate-500">
                      <svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" strokeWidth="1.7" aria-hidden="true">
                        <rect x="5" y="10" width="14" height="11" rx="2" />
                        <path d="M8 10V7a4 4 0 0 1 8 0v3" />
                      </svg>
                      Secure checkout · nothing is charged until you confirm on the next step
                    </p>
                  </section>
                )}

                {methods.bankTransfer && page.supersededCheckout && (
                  <button type="button" className={secondaryButton} onClick={() => reportPrevious(page.supersededCheckout!)}>
                    Report a transfer already sent to the previous account
                  </button>
                )}
              </>
            )}

            {page.invoiceState === "PAYABLE" && !selectedTarget && (
              <p className="rounded-xl bg-[#F7F8F7] p-4 text-sm text-slate-600" role="status">
                There is no amount outstanding on this link right now. If you have just paid, the school may still
                be confirming it — please do not pay again.
              </p>
            )}
          </>
        )}
      </CheckoutCard>

      {page && page.claims.length > 0 && (
        <>
          <button type="button" className={secondaryButton} onClick={() => void load()}>Refresh payment status</button>
          {page.claims.map((claim) => (
            <TransferStatusCard key={claim.id} status={supersededIds.has(claim.id) ? claimStatus(claim) : status(claim)} />
          ))}
        </>
      )}
    </CheckoutShell>
  );
}
