"use client";

// Shared presentation for the public checkout (/pay/[token]) and the
// Paystack return page (/pay/return, also /parents/pay/return on a school's
// own address). Display only: every figure shown comes from the API.

import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { formatKobo, type PublicOnlinePaymentDto } from "@school-kit/types";
import { CheckoutBrand } from "@/components/finance/payment-methods";
import { ReceiptDownload } from "@/components/finance/receipt-download";
import {
  InFlightGuard,
  PublicCheckoutError,
  createPublicCheckoutClient,
  onlineOutcome,
  onlineReceiptPath,
  verifyDelayMs,
} from "@/lib/public-checkout";

/**
 * Server verification for one attempt, with bounded backoff polling while
 * the outcome can still change (pending, allocation unconfirmed, receipt
 * generating). Callback query parameters are never consulted. After the
 * bounded polls, only the payer's explicit "check again" retries.
 */
export function useOnlineVerification(token: string, attemptId: string | null) {
  const [dto, setDto] = useState<PublicOnlinePaymentDto>();
  const [error, setError] = useState<PublicCheckoutError>();
  const [checking, setChecking] = useState(false);
  const [pollsExhausted, setPollsExhausted] = useState(false);
  const guard = useRef(new InFlightGuard());
  const pollIndex = useRef(0);
  const stopped = useRef(false);

  useEffect(() => {
    setDto(undefined);
    setError(undefined);
    setPollsExhausted(false);
    pollIndex.current = 0;
    stopped.current = false;
  }, [attemptId]);

  const check = useCallback(async () => {
    if (!attemptId || stopped.current) return;
    await guard.current.run(async () => {
      setChecking(true);
      try {
        const result = await createPublicCheckoutClient().verifyOnline(token, attemptId);
        setDto(result);
        setError(undefined);
        if (!onlineOutcome(result).shouldKeepVerifying) stopped.current = true;
      } catch (cause) {
        const failure =
          cause instanceof PublicCheckoutError
            ? cause
            : new PublicCheckoutError(0, undefined, "Could not check the payment status. Try again.");
        setError(failure);
        // Expired/revoked link or unknown attempt will not fix themselves.
        if (failure.kind === "expired" || failure.kind === "not-found") stopped.current = true;
      } finally {
        setChecking(false);
      }
    });
  }, [token, attemptId]);

  const checkAgain = useCallback(() => {
    pollIndex.current = 0;
    setPollsExhausted(false);
    void check();
  }, [check]);

  useEffect(() => {
    if (!attemptId || stopped.current) return;
    // A new `error` re-arms the next bounded poll after a transient failure;
    // expired/not-found errors are terminal and never poll again.
    if (error && (error.kind === "expired" || error.kind === "not-found")) return;
    if (dto && !onlineOutcome(dto).shouldKeepVerifying) return;
    const delay = verifyDelayMs(pollIndex.current);
    if (delay === null) {
      setPollsExhausted(true);
      return;
    }
    const timer = window.setTimeout(() => {
      pollIndex.current += 1;
      void check();
    }, delay);
    return () => window.clearTimeout(timer);
  }, [attemptId, dto, error, check]);

  return { dto, error, checking, pollsExhausted, checkAgain };
}

export const primaryButton =
  "min-h-12 w-full rounded-xl bg-[#0E5C43] px-4 py-3 text-sm font-semibold text-white transition-colors hover:bg-[#094A35] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#0E5C43] disabled:cursor-not-allowed disabled:opacity-50";
export const secondaryButton =
  "min-h-11 rounded-lg border border-slate-200 bg-white px-3 py-2 text-sm font-semibold text-[#13262E] transition-colors hover:border-[#0E5C43] focus-visible:outline-2 focus-visible:outline-[#0E5C43] disabled:opacity-50";

export function CheckoutShell({ children }: { children: ReactNode }) {
  return (
    <main className="mx-auto grid min-h-screen w-full max-w-[640px] content-start gap-4 px-4 py-6 sm:py-12">
      {children}
      <p className="px-1 text-center text-xs leading-relaxed text-slate-500">
        Payments are recorded against the school invoice. SchoolKit never asks for your banking password or PIN.
      </p>
    </main>
  );
}

export function CheckoutCard({ children, labelledBy }: { children: ReactNode; labelledBy?: string }) {
  return (
    <section
      aria-labelledby={labelledBy}
      className="grid gap-5 rounded-2xl border border-slate-200 bg-white p-5 text-[#13262E] shadow-[0_16px_48px_-24px_rgba(15,23,42,0.35)] sm:p-8"
    >
      <CheckoutBrand />
      {children}
    </section>
  );
}

function StatusIcon({ tone }: { tone: "success" | "pending" | "attention" }) {
  const styles = {
    success: "bg-[#E8F3ED] text-[#0E5C43]",
    pending: "bg-[#EDF7FC] text-[#087FA9]",
    attention: "bg-amber-50 text-amber-700",
  } as const;
  return (
    <span className={`grid size-12 shrink-0 place-items-center rounded-full ${styles[tone]}`} aria-hidden="true">
      <svg viewBox="0 0 24 24" width="24" height="24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
        {tone === "success" ? (
          <path d="m5 12.5 4.5 4.5L19 7.5" />
        ) : tone === "pending" ? (
          <>
            <circle cx="12" cy="12" r="8.5" />
            <path d="M12 7.5V12l3 2" />
          </>
        ) : (
          <>
            <path d="M12 4 2.8 20h18.4L12 4Z" />
            <path d="M12 10v4.5M12 17.2v.3" />
          </>
        )}
      </svg>
    </span>
  );
}

/**
 * The verified outcome of an online attempt, exactly as the API reported it.
 * SUCCESS means funds were received; `allocatedKobo` is what reached the
 * invoice. Zero allocation is a reconciliation case for the school — never
 * presented with an ordinary receipt.
 */
export function OnlineOutcomeCard({
  dto,
  token,
  checking,
  onCheckAgain,
  onDone,
  doneLabel = "Done",
  children,
}: {
  dto: PublicOnlinePaymentDto;
  token: string;
  checking?: boolean;
  onCheckAgain?: () => void;
  onDone?: () => void;
  doneLabel?: string;
  children?: ReactNode;
}) {
  const outcome = onlineOutcome(dto);
  const allocated = dto.allocatedKobo;

  const copy: Record<typeof outcome.kind, { tone: "success" | "pending" | "attention"; title: string; body: ReactNode }> = {
    pending: {
      tone: "pending",
      title: "Confirming your payment…",
      body: "We are checking with Paystack. This can take a few moments. Please do not pay again while this payment is being confirmed.",
    },
    "success-allocated": {
      tone: "success",
      title: "Payment received",
      body: (
        <>
          {formatKobo(dto.amountKobo)} was received and applied to this invoice.
          {dto.receiptAvailable ? " Your receipt is ready below." : " Your receipt is being prepared — check again shortly."}
        </>
      ),
    },
    "success-surplus": {
      tone: "success",
      title: "Payment received",
      body: (
        <>
          {formatKobo(dto.amountKobo)} was received. {formatKobo(allocated ?? 0)} was applied to this invoice; the
          remaining {formatKobo(outcome.surplusKobo)} is held for the school to reconcile (for example against a
          later balance or a refund). Contact the school if you need it applied differently.
        </>
      ),
    },
    "success-zero-allocation": {
      tone: "attention",
      title: "Payment received — school to reconcile",
      body: (
        <>
          {formatKobo(dto.amountKobo)} was received, but none of it could be applied to this invoice — the balance
          may already have been settled another way. There is no ordinary receipt for this payment. Please contact
          the school so they can reconcile or refund it, and do not pay again.
        </>
      ),
    },
    "success-allocation-unconfirmed": {
      tone: "pending",
      title: "Payment received — applying it now",
      body: `${formatKobo(dto.amountKobo)} was received. We are still confirming how much was applied to this invoice. Check again shortly, and do not pay again.`,
    },
    failed: {
      tone: "attention",
      title: "Payment not completed",
      body: "Paystack did not complete this payment and no money was taken for it. You can reopen the original payment link to try again, or contact the school.",
    },
    reversed: {
      tone: "attention",
      title: "Payment reversed",
      body: "This payment was reversed, so it no longer counts towards the invoice. Contact the school before paying again so they can confirm the current balance.",
    },
  };
  const { tone, title, body } = copy[outcome.kind];

  return (
    <div className="grid gap-4" role="status" aria-live="polite">
      <div className="flex items-start gap-3">
        <StatusIcon tone={tone} />
        <div className="min-w-0 space-y-1.5">
          <h2 className="text-xl font-semibold tracking-tight">{title}</h2>
          <p className="text-sm leading-relaxed text-slate-600">{body}</p>
        </div>
      </div>

      {(dto.status === "SUCCESS" || dto.status === "REVERSED") && (
        <dl className="grid gap-2 rounded-xl bg-[#F7F8F7] p-4 text-sm">
          <div className="flex items-baseline justify-between gap-4">
            <dt className="text-slate-600">Amount received</dt>
            <dd className="font-semibold tabular-nums">{formatKobo(dto.amountKobo)}</dd>
          </div>
          <div className="flex items-baseline justify-between gap-4">
            <dt className="text-slate-600">Applied to invoice</dt>
            <dd className="font-semibold tabular-nums">{allocated === null ? "Confirming…" : formatKobo(allocated)}</dd>
          </div>
        </dl>
      )}

      {outcome.canDownloadReceipt && (
        <ReceiptDownload publicLink prominent path={onlineReceiptPath(token, dto.attemptId)} />
      )}
      {children}
      <div className="flex flex-wrap gap-2">
        {onCheckAgain && outcome.shouldKeepVerifying && (
          <button type="button" className={secondaryButton} disabled={checking} onClick={onCheckAgain}>
            {checking ? "Checking…" : "Check payment status"}
          </button>
        )}
        {onDone && outcome.terminal && (
          <button type="button" className={secondaryButton} onClick={onDone}>
            {doneLabel}
          </button>
        )}
      </div>
    </div>
  );
}

/** A selectable (not immediately acting) payment-method option. */
export function SelectableMethodCard({
  method,
  title,
  description,
  selected,
  disabled,
  onSelect,
}: {
  method: "paystack" | "transfer";
  title: string;
  description: string;
  selected: boolean;
  disabled?: boolean;
  onSelect: () => void;
}) {
  const isTransfer = method === "transfer";
  return (
    <button
      type="button"
      aria-pressed={selected}
      disabled={disabled}
      onClick={onSelect}
      className={`flex min-h-[78px] w-full items-center gap-3 rounded-xl border p-3.5 text-left text-[#13262E] transition-colors focus-visible:outline-2 focus-visible:outline-[#0E5C43] disabled:opacity-50 ${
        selected ? "border-[#0E5C43] bg-[#F7FAF8] ring-1 ring-[#0E5C43]" : "border-slate-200 bg-white hover:border-[#0E5C43] hover:bg-[#F7FAF8]"
      }`}
    >
      <span
        className={
          isTransfer
            ? "grid size-11 shrink-0 place-items-center rounded-xl bg-[#E8F3ED] text-[#0E5C43]"
            : "grid size-11 shrink-0 place-items-center rounded-xl bg-[#EDF7FC] text-[#087FA9]"
        }
        aria-hidden="true"
      >
        <svg viewBox="0 0 24 24" width="23" height="23" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
          {isTransfer ? (
            <path d="m3 9 9-5 9 5M4 20h16M6 10v7m6-7v7m6-7v7" />
          ) : (
            <>
              <rect x="3" y="5" width="18" height="14" rx="3" />
              <path d="M3 10h18M7 15h4" />
            </>
          )}
        </svg>
      </span>
      <span className="min-w-0 flex-1">
        <span className="block text-sm font-semibold">{title}</span>
        <span className="mt-1 block text-xs leading-relaxed text-slate-600">{description}</span>
      </span>
      <span
        aria-hidden="true"
        className={`grid size-5 shrink-0 place-items-center rounded-full border ${selected ? "border-[#0E5C43] bg-[#0E5C43]" : "border-slate-300 bg-white"}`}
      >
        {selected && (
          <svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="white" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round">
            <path d="m5 12.5 4.5 4.5L19 7.5" />
          </svg>
        )}
      </span>
    </button>
  );
}
