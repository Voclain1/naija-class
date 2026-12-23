"use client";

// Phase 4 / Slice 5 — where the guardian's browser lands after completing
// (or abandoning) Paystack checkout. Paystack appends `?reference=` and
// `?trxref=` to whatever callbackUrl PortalPaymentsService.initiate passed
// (see that file's own comment on why an explicit callbackUrl is needed —
// the default would land the guardian on apps/web, not here).
//
// Polls GET /api/portal/payments/:reference — an ACTIVE verify-and-apply
// (see PortalPaymentsService.verify), not a passive read. Each poll asks
// Paystack directly and applies whatever it reports, so a response is
// always terminal (SUCCESS or FAILED) once it succeeds — there is no
// "still PENDING" response to wait out anymore, unlike the original
// pure-read design this replaced. The only reason a poll doesn't resolve
// immediately is a transient failure reaching Paystack (or our own API) —
// so retries here are backing off a real error, not waiting on an async
// webhook. After a few failed attempts, the page offers a manual
// "Check again" instead of silently giving up.

import Link from "@/components/portal-link";
import { useSearchParams } from "next/navigation";
import { Suspense, useEffect, useState } from "react";

import type { PortalPaymentDto } from "@school-kit/types";
import { formatKobo } from "@school-kit/types";

import { paymentOutcomeCopy } from "@/lib/checkout-methods";
import { ReceiptDownload } from "@/components/finance/receipt-download";

const POLL_INTERVAL_MS = 3000;
const MAX_ATTEMPTS = 5; // ~15 seconds of retries against transient failures

type PollState =
  | { kind: "polling"; attempt: number }
  | { kind: "unresolved" } // repeated attempts to reach Paystack failed
  | { kind: "error"; message: string } // non-retryable: bad/forbidden reference
  | { kind: "resolved"; payment: PortalPaymentDto };

export default function PaymentCallbackPage() {
  return (
    <Suspense
      fallback={
        <main className="mx-auto flex min-h-screen w-full max-w-md flex-col items-center justify-center gap-6 px-4 text-center">
          <p className="text-sm text-muted-foreground">Loading…</p>
        </main>
      }
    >
      <PaymentCallbackContent />
    </Suspense>
  );
}

function PaymentCallbackContent() {
  const searchParams = useSearchParams();
  const reference = searchParams.get("reference");
  const [state, setState] = useState<PollState>({ kind: "polling", attempt: 0 });
  const [retryToken, setRetryToken] = useState(0);

  useEffect(() => {
    if (!reference) {
      // Missing return state: we cannot verify anything from this URL, and
      // callback parameters are never proof of payment either way.
      setState({
        kind: "error",
        message:
          "We could not find the payment to confirm from this link. If money left your account, please do not pay again — open your child's invoice to see the current balance, or contact the school.",
      });
      return;
    }
    // Capture the validated reference in a non-null local: TypeScript does
    // not preserve the narrowing above inside the nested async poll().
    const validatedReference: string = reference;

    // Per-run cancellation: unmount, a route/reference change or a manual
    // retry tears this run down, so a late or stale response can never
    // overwrite a newer run's state or schedule a timer after cleanup.
    let cancelled = false;
    const controller = new AbortController();
    let attempt = 0;
    let timer: ReturnType<typeof setTimeout> | null = null;

    function scheduleRetry() {
      if (cancelled) return;
      setState({ kind: "polling", attempt });
      timer = setTimeout(() => void poll(), POLL_INTERVAL_MS);
    }

    async function poll() {
      attempt += 1;
      try {
        const res = await fetch(`/api/portal/payments/${encodeURIComponent(validatedReference)}`, {
          cache: "no-store",
          signal: controller.signal,
        });
        if (cancelled) return;

        if (res.ok) {
          const payment = (await res.json()) as PortalPaymentDto;
          if (cancelled) return;
          // PENDING is not a result. Keep verifying (server-side) for the
          // retry window, then offer a manual re-check — never report it
          // as "not completed", which invites a second payment.
          if (payment.status === "PENDING" && attempt < MAX_ATTEMPTS) {
            scheduleRetry();
            return;
          }
          setState({ kind: "resolved", payment });
          return;
        }

        // Not retryable — a bad reference or another guardian's payment
        // will fail the same way every time, so show it immediately
        // rather than burning the retry budget on it.
        if (res.status === 404 || res.status === 403) {
          const body: unknown = await res.json().catch(() => null);
          if (cancelled) return;
          const message =
            body !== null && typeof body === "object" && "error" in body
              ? ((body as { error?: { message?: string } }).error?.message ??
                  "Something went wrong. Try again.")
              : "Something went wrong. Try again.";
          setState({ kind: "error", message });
          return;
        }

        // Retryable — our own attempt to confirm with Paystack failed
        // transiently (e.g. Paystack's API errored). Back off and retry.
        if (attempt >= MAX_ATTEMPTS) {
          setState({ kind: "unresolved" });
          return;
        }
        scheduleRetry();
      } catch {
        if (cancelled) return;
        if (attempt >= MAX_ATTEMPTS) {
          setState({ kind: "unresolved" });
          return;
        }
        scheduleRetry();
      }
    }

    setState({ kind: "polling", attempt: 0 });
    void poll();
    return () => {
      cancelled = true;
      controller.abort();
      if (timer) clearTimeout(timer);
    };
  }, [reference, retryToken]);

  return (
    <main className="mx-auto flex min-h-screen w-full max-w-md flex-col items-center justify-center gap-6 px-4 text-center">
      {state.kind === "polling" && (
        <>
          <h1 className="text-xl font-semibold tracking-tight">Confirming your payment…</h1>
          <p className="text-sm text-muted-foreground">This usually only takes a moment.</p>
        </>
      )}

      {state.kind === "unresolved" && (
        <>
          <h1 className="text-xl font-semibold tracking-tight">Couldn&apos;t confirm yet</h1>
          <p className="text-sm text-muted-foreground">
            We tried checking with Paystack a few times but didn&apos;t get a
            clear result. This doesn&apos;t mean the payment failed — it
            usually means Paystack (or the connection to them) was slow to
            respond. Try checking again, or view your child&apos;s invoice
            directly.
          </p>
          <button
            type="button"
            onClick={() => setRetryToken((n) => n + 1)}
            className="rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground"
          >
            Check again
          </button>
        </>
      )}

      {state.kind === "error" && (
        <>
          <h1 className="text-xl font-semibold tracking-tight text-destructive">
            Something went wrong
          </h1>
          <p role="alert" className="text-sm text-destructive">
            {state.message}
          </p>
        </>
      )}

      {state.kind === "resolved" && (() => {
        const copy = paymentOutcomeCopy(state.payment);
        const { amount, allocatedKobo, unappliedKobo } = state.payment;
        return (
          <>
            <h1 className={`text-xl font-semibold tracking-tight ${copy.tone === "success" ? "text-emerald-600" : copy.tone === "danger" ? "text-destructive" : ""}`}>
              {copy.heading}
            </h1>
            <p className="text-sm text-muted-foreground">{copy.body}</p>
            {state.payment.status === "SUCCESS" && (
              <dl className="grid gap-1 text-sm">
                <div className="flex justify-between gap-6"><dt className="text-muted-foreground">Funds received</dt><dd className="font-medium tabular-nums">{formatKobo(amount)}</dd></div>
                {state.payment.purpose === "WALLET" ? (
                  <div className="flex justify-between gap-6"><dt className="text-muted-foreground">Added to wallet</dt><dd className="font-medium tabular-nums">{formatKobo(state.payment.creditGrantedKobo ?? amount)}</dd></div>
                ) : (
                  <div className="flex justify-between gap-6"><dt className="text-muted-foreground">Applied to invoice</dt><dd className="font-medium tabular-nums">{formatKobo(allocatedKobo ?? 0)}</dd></div>
                )}
                {(unappliedKobo ?? 0) > 0 && (
                  <div className="flex justify-between gap-6"><dt className="text-muted-foreground">Held for school review</dt><dd className="font-medium tabular-nums">{formatKobo(unappliedKobo ?? 0)}</dd></div>
                )}
              </dl>
            )}
            {copy.receiptEligible && (
              <ReceiptDownload prominent path={`/api/portal/students/${encodeURIComponent(state.payment.studentId)}/payments/${encodeURIComponent(state.payment.id)}/receipt.pdf`} />
            )}
            {state.payment.status === "PENDING" && (
              <button type="button" onClick={() => setRetryToken((n) => n + 1)}
                className="rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground">
                Check again
              </button>
            )}
          </>
        );
      })()}

      {state.kind === "resolved" && (
        <Link
          href={`/students/${state.payment.studentId}`}
          className="text-sm text-primary underline"
        >
          {state.payment.purpose === "WALLET" ? "Back to your child's page" : "Back to invoice"}
        </Link>
      )}
      {(state.kind === "unresolved" || state.kind === "error") && (
        <Link href="/" className="text-sm text-primary underline">
          Back to your children
        </Link>
      )}
    </main>
  );
}
