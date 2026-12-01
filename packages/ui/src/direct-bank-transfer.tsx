"use client";

import { useId, useRef, useState, type FormEvent, type ReactNode } from "react";

const field = "min-h-11 w-full rounded-lg border border-input bg-background px-3 py-2 text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";
const primary = "min-h-11 rounded-lg bg-primary px-4 py-2 text-sm font-semibold text-primary-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50";
const secondary = "min-h-11 rounded-lg border bg-card px-3 py-2 text-sm font-semibold focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50";

export type TransferDestination = { bankName: string; accountName: string; accountNumber: string };
export type TransferDraft = {
  amountKobo: string;
  payerName: string;
  transferredAt: string;
  bankReference: string;
  proof?: File;
};

export type TransferStatus =
  | { kind: "pending"; proofQuarantined?: boolean; amount: string; reference: string; submittedAt: string }
  | { kind: "rejected"; amount: string; reference: string; submittedAt: string; reason: string; retry?: () => void }
  | { kind: "approved"; amount: string; reference: string; submittedAt: string; remaining?: string; receipt?: ReactNode };

export function transferAmountKobo(value: string): string | null {
  const match = /^(\d{1,16})(?:\.(\d{1,2}))?$/.exec(value.trim());
  if (!match) return null;
  const amount = BigInt(match[1]!) * 100n + BigInt((match[2] ?? "").padEnd(2, "0"));
  return amount > 0n ? amount.toString() : null;
}

export function transferProofError(file: File, maxBytes: number, types: readonly string[]): string | null {
  if (!types.includes(file.type)) return "Choose a supported proof file.";
  if (file.size === 0) return "The proof file is empty.";
  if (file.size > maxBytes) return "The proof file exceeds the upload limit.";
  return null;
}

export function TransferField({ title, children }: { title: string; children: ReactNode }) {
  return <label className="grid gap-1.5 text-sm font-medium">{title}{children}</label>;
}

export function TransferStatusCard({ status }: { status: TransferStatus }) {
  const heading = status.kind === "pending" ? "Awaiting school confirmation"
    : status.kind === "rejected" ? "Transfer submission rejected" : "Payment confirmed";
  return (
    <section aria-label={heading} className="grid gap-4 rounded-2xl border bg-card p-5 shadow-sm sm:p-7">
      <div role="status">
        <h2 className="text-xl font-semibold tracking-tight">{heading}</h2>
        <p className="mt-1 text-sm text-muted-foreground">
          {status.kind === "pending" && "The school will check its bank statement. Your invoice updates after confirmation. Do not transfer again for this submission."}
          {status.kind === "rejected" && status.reason}
          {status.kind === "approved" && "The school confirmed this payment and recorded it against your invoice."}
        </p>
      </div>
      <dl className="grid min-w-0 gap-2 text-sm sm:grid-cols-2">
        <div><dt className="text-muted-foreground">{status.kind === "approved" ? "Confirmed amount" : "Submitted amount"}</dt><dd className="font-semibold">{status.amount}</dd></div>
        <div><dt className="text-muted-foreground">Submission reference</dt><dd className="break-all font-semibold">{status.reference}</dd></div>
        <div><dt className="text-muted-foreground">Submitted</dt><dd>{status.submittedAt}</dd></div>
        {status.kind === "approved" && status.remaining !== undefined && (
          <div><dt className="text-muted-foreground">Outstanding balance</dt><dd className="font-semibold">{status.remaining}</dd></div>
        )}
      </dl>
      {status.kind === "pending" && status.proofQuarantined && <p className="text-sm">The school has your submission. Its attachment is quarantined until it can be scanned.</p>}
      {status.kind === "approved" && status.receipt}
      {status.kind === "rejected" && status.retry && (
        <button type="button" className={secondary} onClick={status.retry}>Correct and resubmit</button>
      )}
    </section>
  );
}

export type TransferCheckoutProps = {
  brand?: ReactNode;
  schoolName: string;
  invoiceReference?: string;
  previousReference?: string;
  instalmentReference?: string;
  outstanding?: string;
  payable: string;
  transferReference: string;
  destination?: TransferDestination | null;
  validate?: (draft: TransferDraft) => string | null;
  expires?: string;
  notice?: string;
  proof?: { types: readonly string[]; maxBytes: number; description: string };
  amountLimitKobo?: string;
  stale?: string;
  onSubmit: (draft: TransferDraft) => Promise<TransferStatus>;
};

export function TransferCheckout(props: TransferCheckoutProps) {
  const [status, setStatus] = useState<TransferStatus | null>(null);
  const [copy, setCopy] = useState("");
  const [error, setError] = useState("");
  const [fileError, setFileError] = useState("");
  const [busy, setBusy] = useState(false);
  const submitting = useRef(false);
  const fileMessage = useId();

  async function copyValue(value: string, label: string) {
    try {
      await navigator.clipboard.writeText(value);
      setCopy(`${label} copied.`);
    } catch {
      setCopy(`Select and copy the ${label.toLowerCase()} shown above.`);
    }
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (submitting.current || props.stale) return;
    const form = new FormData(event.currentTarget);
    if (props.previousReference && form.get("previous") !== "on") return;
    const amountKobo = transferAmountKobo(String(form.get("amount") ?? ""));
    const payerName = String(form.get("payer") ?? "").trim();
    const enteredDate = String(form.get("date") ?? "");
    const date = new Date(enteredDate);
    const file = form.get("proof");
    const proof = file instanceof File && file.name ? file : undefined;
    const proofError = proof && props.proof ? transferProofError(proof, props.proof.maxBytes, props.proof.types) : null;
    setFileError(proofError ?? "");
    if (!amountKobo || (props.amountLimitKobo && BigInt(amountKobo) > BigInt(props.amountLimitKobo))) {
      setError("Enter a valid transfer amount within the allowed limit.");
      return;
    }
    if (!payerName || !enteredDate || Number.isNaN(date.getTime())) {
      setError("Enter the payer’s account name and transfer date and time.");
      return;
    }
    if (proofError) return;
    const draft = {
      amountKobo, payerName, transferredAt: date.toISOString(),
      bankReference: String(form.get("reference") ?? "").trim(), proof,
    };
    const validation = props.validate?.(draft);
    if (validation) {
      setError(validation);
      return;
    }
    submitting.current = true;
    setBusy(true);
    setError("");
    try {
      const result = await props.onSubmit(draft);
      setStatus(result);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not submit the transfer. Try again.");
    } finally {
      submitting.current = false;
      setBusy(false);
    }
  }

  return (
    <div className="mx-auto grid w-full max-w-5xl gap-6 px-4 py-6 sm:px-6 sm:py-10">
      {props.brand}
      <header>
        <p className="text-sm font-medium text-muted-foreground">{props.schoolName}</p>
        <h1 className="mt-1 text-3xl font-bold tracking-tight sm:text-4xl">Direct bank transfer</h1>
        {(props.invoiceReference || props.instalmentReference) && <p className="mt-2 break-words text-sm text-muted-foreground">
          {[props.invoiceReference && `Invoice ${props.invoiceReference}`, props.instalmentReference].filter(Boolean).join(" · ")}
        </p>}
      </header>
      {props.stale ? <p role="alert" className="rounded-xl border bg-card p-5">{props.stale}</p>
        : status ? <TransferStatusCard status={status} />
        : <div className={props.destination ? "grid min-w-0 gap-5 md:grid-cols-2 md:items-start" : "grid min-w-0 gap-5"}>
          {props.destination && <section className="grid min-w-0 gap-5 rounded-2xl border bg-card p-5 shadow-sm sm:p-7" aria-label="Transfer instructions">
            <div className="grid gap-1 rounded-xl bg-accent p-4">
              <span className="text-sm text-muted-foreground">Amount payable</span>
              <strong className="break-words text-3xl font-semibold tracking-tight">{props.payable}</strong>
              {props.outstanding !== undefined && <span className="text-sm text-muted-foreground">Invoice outstanding {props.outstanding}</span>}
            </div>
            <div>
              <h2 className="text-lg font-semibold">Send to the school’s bank account</h2>
              <p className="mt-1 text-sm text-muted-foreground">Make the transfer in your banking app. The school will check for the actual credit before recording payment.</p>
            </div>
            <dl className="grid gap-3 text-sm">
              <div><dt className="text-muted-foreground">Bank</dt><dd className="font-semibold">{props.destination.bankName}</dd></div>
              <div><dt className="text-muted-foreground">Account name</dt><dd className="break-words font-semibold">{props.destination.accountName}</dd></div>
              <div>
                <dt className="text-muted-foreground">Account number</dt>
                <dd className="flex flex-wrap items-center justify-between gap-2">
                  <span className="select-all text-lg font-semibold tabular-nums tracking-wide">{props.destination.accountNumber}</span>
                  <button type="button" className={secondary} onClick={() => void copyValue(props.destination!.accountNumber, "Account number")}>Copy account number</button>
                </dd>
              </div>
              <div>
                <dt className="text-muted-foreground">Use this transfer description</dt>
                <dd className="flex flex-wrap items-center justify-between gap-2">
                  <span className="select-all break-all font-semibold">{props.transferReference}</span>
                  <button type="button" className={secondary} onClick={() => void copyValue(props.transferReference, "Reference")}>Copy reference</button>
                </dd>
              </div>
            </dl>
            <p aria-live="polite" className="text-sm text-muted-foreground">{copy}</p>
            {props.expires && <p className="text-sm text-muted-foreground">Checkout expires {props.expires}.</p>}
            {props.notice && <p role="status" className="rounded-lg border bg-accent p-3 text-sm">{props.notice}</p>}
          </section>}
          <form className="grid min-w-0 gap-4 rounded-2xl border bg-card p-5 shadow-sm sm:p-7" onSubmit={submit} aria-busy={busy}>
            <div>
              <h2 className="text-lg font-semibold">Tell the school about your transfer</h2>
              <p className="mt-1 text-sm text-muted-foreground">Enter what you actually sent, even if it only covers part of the invoice.</p>
            </div>
            {props.previousReference && <label className="flex items-start gap-2 rounded-lg border bg-accent p-3 text-sm">
              <input className="mt-1" type="checkbox" name="previous" required />
              <span>I already transferred to the previous account (reference {props.previousReference}). Do not send another transfer.</span>
            </label>}
            <TransferField title="Amount transferred (₦)"><input className={field} name="amount" inputMode="decimal" required /></TransferField>
            <TransferField title="Payer account name"><input className={field} name="payer" required /></TransferField>
            <TransferField title="Transfer date and time (your local time)"><input className={field} name="date" type="datetime-local" required /></TransferField>
            <TransferField title="Bank transaction reference (optional)"><input className={field} name="reference" /></TransferField>
            {props.proof && <div className="grid gap-2">
              <TransferField title="Proof of payment (optional)">
                <input className={field} name="proof" type="file" accept={props.proof.types.join(",")} aria-describedby={fileMessage}
                  aria-invalid={Boolean(fileError)} onChange={(event) => {
                    const file = event.currentTarget.files?.[0];
                    setFileError(file ? transferProofError(file, props.proof!.maxBytes, props.proof!.types) ?? "" : "");
                  }} />
              </TransferField>
              <p id={fileMessage} className="text-sm text-muted-foreground">{props.proof.description}</p>
              {fileError && <p role="alert" className="text-sm text-destructive">{fileError}</p>}
            </div>}
            {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
            <button className={primary} type="submit" disabled={busy || Boolean(fileError)}>{busy ? "Submitting transfer…" : "I’ve made the transfer"}</button>
          </form>
        </div>}
    </div>
  );
}
