"use client";

// Parent student-wallet card (docs/modules/student-credit.md): balance,
// ledger history and — when the school has switched the wallet on and
// Paystack checkout is live — an any-amount top-up. Renders from the
// guardian invoice payload's wallet/credit fields; the student portal
// payload never carries them. Balances are the API's figures, never
// computed here; the only arithmetic is parsing the typed naira amount.
//
// Flag discipline: wallet off with nothing held renders nothing. Wallet
// off with money/history stays visible without a top-up form, so held
// money is never stranded behind a hidden card. The school's payment
// preference only orders emphasis (walletCta) — paying an invoice
// directly always stays available below.

import { useRef, useState } from "react";

import type {
  PaystackInitResponseDto,
  PortalInvoiceDto,
  PortalStudentCreditEntryDto,
  PortalStudentWalletDto,
} from "@school-kit/types";

import {
  guardianCheckoutRecovery,
  paystackRedirectUrl,
} from "@/lib/checkout-methods";
import { portalPath, schoolCodeHere } from "@/lib/portal-path";
import { walletAmountToKobo, walletCta } from "@/lib/wallet-topup";

const KIND_LABELS: Record<string, string> = {
  GRANT: "Overpayment held in wallet",
  APPLY: "Applied to an invoice",
  REVERSE_GRANT: "Credit grant reversed",
  REVERSE_APPLY: "Application reversed",
  REFUND_OUT: "Refunded to you",
  WRONG_ACCOUNT_OUT: "Moved to another student (wrong account)",
  WRONG_ACCOUNT_IN: "Received from another student (wrong account)",
  MANUAL_GRANT: "Wallet money added by the school",
  MANUAL_ADJUST: "Balance adjustment by the school",
};

function formatNaira(kobo: number): string {
  return `₦${(kobo / 100).toLocaleString("en-NG", { minimumFractionDigits: 2 })}`;
}

function formatDate(value: string | Date): string {
  const d = typeof value === "string" ? new Date(value) : value;
  return Number.isNaN(d.getTime())
    ? ""
    : d.toLocaleDateString("en-NG", { day: "numeric", month: "short", year: "numeric" });
}

export function StudentCreditCard({
  studentId,
  firstName,
  wallet,
  creditBalanceKobo,
  creditEntries,
  invoices,
}: {
  studentId: string;
  firstName: string;
  wallet?: PortalStudentWalletDto;
  creditBalanceKobo?: number;
  creditEntries?: PortalStudentCreditEntryDto[];
  invoices: PortalInvoiceDto[];
}) {
  const cta = walletCta(wallet, Boolean(creditEntries?.length));
  const [amount, setAmount] = useState("");
  const [state, setState] = useState<
    { kind: "idle" } | { kind: "starting" } | { kind: "error"; message: string }
  >({ kind: "idle" });
  const starting = useRef(false);
  // One requestId per top-up intent (amount included), retained across
  // ambiguous retries so a replay resumes the same checkout; a definitive
  // server rejection clears it. Same rule as invoice checkout.
  const intent = useRef<{ amountKobo: number; requestId: string } | undefined>(undefined);

  if (!cta.visible) return null;
  const balanceKobo = wallet?.balanceKobo ?? creditBalanceKobo ?? 0;
  const invoiceLabel = (invoiceId: string | null): string | null => {
    if (!invoiceId) return null;
    const invoice = invoices.find((row) => row.id === invoiceId);
    return invoice ? `${invoice.term.name} invoice` : null;
  };

  async function onTopUp() {
    if (starting.current) return;
    const amountKobo = walletAmountToKobo(amount);
    if (amountKobo === null) {
      setState({ kind: "error", message: "Enter an amount of at least ₦1, for example 5000 or 5,000.50." });
      return;
    }
    starting.current = true;
    setState({ kind: "starting" });
    if (intent.current?.amountKobo !== amountKobo) {
      intent.current = { amountKobo, requestId: crypto.randomUUID() };
    }
    try {
      const res = await fetch(`/api/portal/students/${encodeURIComponent(studentId)}/wallet/top-up`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          amountKobo,
          returnTo: schoolCodeHere() ? "school" : "portal",
          requestId: intent.current.requestId,
        }),
      });
      const body: unknown = await res.json().catch(() => null);
      if (!res.ok) {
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
            window.location.href = portalPath(`/payments/callback?reference=${encodeURIComponent(recovery.reference)}`);
            return;
          }
          if (payment?.status === "FAILED" || payment?.status === "REVERSED") {
            intent.current = undefined;
            starting.current = false;
            setState({
              kind: "error",
              message: "Your earlier top-up attempt did not go through. No charge was applied — you can try again.",
            });
            return;
          }
          starting.current = false;
          setState({
            kind: "error",
            message: "A top-up attempt is already in progress and we could not confirm it yet. Please do not pay again — check the wallet balance in a few minutes, or contact the school.",
          });
          return;
        }
        const message =
          body !== null && typeof body === "object" && "error" in body
            ? ((body as { error?: { message?: string } }).error?.message ??
                "Something went wrong. Try again.")
            : "Could not reach the server. Try again in a moment.";
        intent.current = undefined;
        starting.current = false;
        setState({ kind: "error", message });
        return;
      }
      const redirect = paystackRedirectUrl(
        (body as PaystackInitResponseDto | null)?.authorizationUrl,
      );
      if (!redirect) {
        starting.current = false;
        setState({
          kind: "error",
          message: "We could not open the payment page. If money left your account, please do not pay again. Tap Add money again to resume the same top-up, or contact the school.",
        });
        return;
      }
      window.location.href = redirect;
    } catch {
      starting.current = false;
      setState({
        kind: "error",
        message: "Could not reach the server. Tap Add money again to resume the same top-up — it will not create a second one.",
      });
    }
  }

  return (
    <section
      aria-label={`Student wallet for ${firstName}`}
      className="flex min-w-0 flex-col gap-3 rounded-lg border border-emerald-300 bg-emerald-50 p-4 shadow-sm dark:border-emerald-800 dark:bg-emerald-950"
    >
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h3 className="text-base font-semibold tracking-tight">
          {firstName}&apos;s student wallet
        </h3>
        <p className="text-xl font-bold tabular-nums">{formatNaira(balanceKobo)}</p>
      </div>
      <p className="text-sm text-muted-foreground">
        {balanceKobo > 0
          ? "This money is on your child's account with the school. It can be applied to a later invoice or refunded — contact the bursary if you would like either."
          : "Add money ahead of future bills. It stays on your child's account until the school applies it to an invoice."}
      </p>
      {cta.preferenceNote && (
        <p className="text-sm text-muted-foreground">{cta.preferenceNote}</p>
      )}
      {wallet?.enabled && wallet.collectionReference && (
        <div className="rounded-md border border-emerald-300 bg-background/70 p-3 text-sm dark:border-emerald-800">
          <p className="font-semibold">Or transfer directly to the school</p>
          <p className="mt-1 break-words">{wallet.collectionDisplayName}</p>
          {wallet.settlement ? (
            <p className="mt-1 break-words">{wallet.settlement.bankName} · {wallet.settlement.accountName} · <span className="font-mono font-semibold">{wallet.settlement.accountNumber}</span></p>
          ) : <p className="mt-1 text-muted-foreground">Ask the bursary for the school account number.</p>}
          <p className="mt-2">Put this exact reference in your transfer narration:</p>
          <p className="mt-1 break-all rounded bg-emerald-100 px-2 py-1 font-mono font-bold dark:bg-emerald-900">{wallet.collectionReference}</p>
          <p className="mt-1 text-xs text-muted-foreground">Any amount. It is added to {firstName}&apos;s wallet once the school confirms it on their statement.</p>
        </div>
      )}
      {cta.canTopUp && (
        <div className="flex flex-col gap-2">
          <label className="flex flex-col gap-1 text-sm font-medium">
            Amount to add (₦)
            <input
              inputMode="decimal"
              autoComplete="off"
              placeholder="e.g. 5000"
              value={amount}
              onChange={(event) => setAmount(event.target.value)}
              className="min-h-11 w-full rounded-md border border-input bg-background px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-ring"
            />
          </label>
          <button
            type="button"
            disabled={state.kind === "starting"}
            onClick={() => void onTopUp()}
            className={
              cta.walletPrimary
                ? "min-h-11 rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground disabled:opacity-50"
                : "min-h-11 rounded-md border border-input bg-background px-4 py-2 text-sm font-medium disabled:opacity-50"
            }
          >
            {state.kind === "starting" ? "Opening payment page…" : "Add money to wallet"}
          </button>
          <p className="text-xs text-muted-foreground">
            Any amount from ₦1. You will finish on Paystack&apos;s secure page; the
            money settles to the school and is added to the wallet once confirmed.
          </p>
        </div>
      )}
      {state.kind === "error" && (
        <p role="alert" className="text-sm text-destructive">{state.message}</p>
      )}
      {creditEntries && creditEntries.length > 0 && (
        <ul className="divide-y divide-emerald-200/70 dark:divide-emerald-900">
          {creditEntries.map((entry) => {
            const target = entry.kind === "APPLY" ? invoiceLabel(entry.targetInvoiceId) : null;
            const label = entry.walletTopUp
              ? "Added to wallet"
              : target
                ? `Applied to ${target}`
                : (KIND_LABELS[entry.kind] ?? "Credit entry");
            return (
              <li key={entry.id} className="grid gap-0.5 py-2 text-sm">
                <div className="flex flex-wrap items-baseline justify-between gap-2">
                  <span className="min-w-0 break-words font-medium">{label}</span>
                  <span className="tabular-nums font-semibold">
                    {entry.amountKobo < 0
                      ? `−${formatNaira(-entry.amountKobo)}`
                      : `+${formatNaira(entry.amountKobo)}`}
                  </span>
                </div>
                <p className="text-xs text-muted-foreground">{formatDate(entry.createdAt)}</p>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
