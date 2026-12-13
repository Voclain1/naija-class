"use client";

// Return from Paystack for a public-link online payment.
//
// The pairing (token + attemptId) comes from same-tab sessionStorage only.
// Paystack callback query parameters are ignored entirely — they are never
// proof of payment — and are stripped from the address bar so they are not
// kept in screenshots or history. Status comes exclusively from
// POST /api/public-pay/:token/online/:attemptId/verify, polled with bounded
// backoff while it can still change.

import { useEffect, useRef, useState } from "react";
import {
  clearCheckoutSession, clearInitiation, onlineOutcome, readReturnState, sessionStorageOrNull,
  type ReturnState,
} from "@/lib/public-checkout";
import {
  CheckoutCard, CheckoutShell, OnlineOutcomeCard, primaryButton, secondaryButton,
  useOnlineVerification,
} from "../checkout-ui";

export function PaymentReturn() {
  const [pairing, setPairing] = useState<ReturnState | null | undefined>(undefined);
  const [finished, setFinished] = useState(false);
  const finishedAttempt = useRef<string | null>(null);

  useEffect(() => {
    // Drop any callback parameters without reading them as evidence.
    if (window.location.search || window.location.hash) {
      window.history.replaceState(null, "", window.location.pathname);
    }
    setPairing(readReturnState(sessionStorageOrNull()));
  }, []);

  const verification = useOnlineVerification(pairing?.token ?? "", pairing?.attemptId ?? null);
  const dto = verification.dto;
  const outcome = dto ? onlineOutcome(dto) : null;
  const outcomeTerminal = outcome?.terminal ?? false;

  // Terminal outcome reached: the initiation record is spent. The return
  // pairing itself is cleared when the payer taps Done (or the tab closes),
  // so a reload while reading the result can still show the receipt.
  useEffect(() => {
    if (!dto || !outcomeTerminal || finishedAttempt.current === dto.attemptId) return;
    finishedAttempt.current = dto.attemptId;
    clearInitiation(sessionStorageOrNull());
  }, [dto, outcomeTerminal]);

  const prefix =
    typeof window !== "undefined" && window.location.pathname.startsWith("/parents/") ? "/parents" : "";
  const backToPayment = pairing ? `${prefix}/pay/${encodeURIComponent(pairing.token)}` : null;

  function done() {
    clearCheckoutSession(sessionStorageOrNull());
    setFinished(true);
  }

  return (
    <CheckoutShell>
      <CheckoutCard>
        <header className="grid gap-1">
          <p className="text-xs font-semibold uppercase tracking-wider text-slate-500">School payment</p>
          <h1 className="text-2xl font-semibold tracking-tight">Payment status</h1>
        </header>

        {pairing === undefined && (
          <p role="status" className="text-sm text-slate-600">Checking your payment…</p>
        )}

        {pairing === null && !finished && (
          <div className="grid gap-3" role="status">
            <h2 className="text-lg font-semibold">We could not resume this payment here</h2>
            <p className="text-sm leading-relaxed text-slate-600">
              This page confirms a payment only in the same tab where it was started, so we cannot show its status
              from this link alone. Please reopen the original payment link the school sent you and check the
              status there. If money has left your account, do not pay again — contact the school and they can
              reconcile the payment.
            </p>
          </div>
        )}

        {pairing && !dto && !verification.error && (
          <p role="status" className="text-sm text-slate-600">
            Confirming your payment with Paystack… Please do not pay again while we check.
          </p>
        )}

        {pairing && verification.error && !dto && (
          <div className="grid gap-3" role="alert">
            <h2 className="text-lg font-semibold">
              {verification.error.kind === "expired"
                ? "This payment link has expired or been revoked"
                : verification.error.kind === "not-found"
                  ? "We could not find this payment attempt"
                  : "We could not confirm the payment yet"}
            </h2>
            <p className="text-sm leading-relaxed text-slate-600">{verification.error.message}</p>
            {verification.error.kind !== "expired" && verification.error.kind !== "not-found" && (
              <button
                type="button"
                className={secondaryButton}
                disabled={verification.checking}
                onClick={verification.checkAgain}
              >
                {verification.checking ? "Checking…" : "Check payment status again"}
              </button>
            )}
            {backToPayment && (
              <a className={`${secondaryButton} inline-flex items-center justify-center`} href={backToPayment}>
                Back to the payment page
              </a>
            )}
          </div>
        )}

        {pairing && dto && !finished && (
          <OnlineOutcomeCard
            dto={dto}
            token={pairing.token}
            checking={verification.checking}
            onCheckAgain={verification.checkAgain}
            onDone={done}
          >
            {verification.error && (
              <p role="alert" className="text-sm leading-relaxed text-slate-600">{verification.error.message}</p>
            )}
            {verification.pollsExhausted && outcome?.shouldKeepVerifying && (
              <p className="text-sm leading-relaxed text-slate-600">
                Still confirming with Paystack. You can check again, reopen the original payment link later, or
                contact the school — please do not pay again until this payment is confirmed or the school advises
                you.
              </p>
            )}
            {backToPayment && outcome?.terminal && (
              <a className={`${secondaryButton} inline-flex items-center justify-center`} href={backToPayment}>
                Back to the payment page
              </a>
            )}
          </OnlineOutcomeCard>
        )}

        {finished && (
          <div className="grid gap-3" role="status">
            <h2 className="text-lg font-semibold">All done</h2>
            <p className="text-sm leading-relaxed text-slate-600">
              This tab no longer holds your payment link details. To see the invoice or download a receipt again,
              reopen the original payment link from the school.
            </p>
            {backToPayment && (
              <a className={`${primaryButton} inline-flex items-center justify-center`} href={backToPayment}>
                Back to the payment page
              </a>
            )}
          </div>
        )}
      </CheckoutCard>
    </CheckoutShell>
  );
}
