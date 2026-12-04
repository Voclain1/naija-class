"use client";

import { useId, useRef, useState, type FormEvent, type ReactNode } from "react";

const field = "min-h-11 w-full min-w-0 max-w-full rounded-lg border border-slate-200 bg-white px-3 py-2.5 text-sm text-[#13262E] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#0E5C43]";
const primary = "min-h-12 rounded-lg bg-[#0E5C43] px-4 py-2 text-sm font-semibold text-white hover:bg-[#094A35] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#0E5C43] disabled:opacity-50";
const secondary = "min-h-11 rounded-lg border border-slate-200 bg-white px-3 py-2 text-sm font-semibold text-[#0E5C43] hover:bg-[#F7FAF8] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#0E5C43] disabled:opacity-50";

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
  return <label className="grid min-w-0 grid-cols-[minmax(0,1fr)] gap-1.5 text-sm font-medium">{title}{children}</label>;
}

export function TransferStatusCard({ status }: { status: TransferStatus }) {
  const heading = status.kind === "pending" ? "Awaiting school confirmation"
    : status.kind === "rejected" ? "Transfer submission rejected" : "Payment confirmed";
  const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(status.reference);
  return (
    <section aria-label={heading} className="mx-auto grid w-full max-w-[960px] overflow-hidden rounded-2xl border border-slate-200 bg-white text-[#13262E] shadow-[0_16px_48px_-24px_rgba(15,23,42,0.35)] md:grid-cols-[minmax(0,1.12fr)_minmax(0,0.88fr)]">
      <div className="grid content-center justify-items-center gap-4 px-6 py-9 text-center sm:p-10">
        <div className={status.kind === "approved" ? "grid size-16 place-items-center rounded-full bg-[#E3F5EB] text-[#0E5C43]" : status.kind === "pending" ? "grid size-16 place-items-center rounded-full bg-[#FFF4DC] text-[#986817]" : "grid size-16 place-items-center rounded-full bg-red-50 text-red-700"} aria-hidden="true">
          <svg viewBox="0 0 24 24" width="32" height="32" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
            {status.kind === "approved" ? <path d="m5 12 4 4L19 6"/> : status.kind === "pending" ? <><circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/></> : <><circle cx="12" cy="12" r="9"/><path d="M12 7v6m0 4h.01"/></>}
          </svg>
        </div>
        <div role="status" className="space-y-2">
          <h2 className="text-xl font-semibold tracking-tight">{heading}</h2>
          <p className="max-w-sm text-sm leading-relaxed text-slate-600">
            {status.kind === "pending" && "The school will check its bank statement. Your invoice updates after confirmation. Do not transfer again for this submission."}
            {status.kind === "rejected" && status.reason}
            {status.kind === "approved" && "The school confirmed this payment and recorded it against your invoice."}
          </p>
        </div>
        {status.kind === "pending" && status.proofQuarantined && <p className="text-sm text-slate-600">The school has your submission. Its attachment is quarantined until it can be scanned.</p>}
        {status.kind === "approved" && <div className="w-full">{status.receipt}</div>}
        {status.kind === "rejected" && status.retry && <button type="button" className={primary + " w-full"} onClick={status.retry}>Correct and resubmit</button>}
      </div>
      <aside className="grid content-start gap-5 border-t border-slate-200 bg-[#F7F8F7] p-5 sm:p-8 md:border-l md:border-t-0" aria-label="Transfer summary">
        <h3 className="text-sm font-semibold">Transfer summary</h3>
        <dl className="grid min-w-0 gap-4 text-sm">
          <div><dt className="text-slate-500">{status.kind === "approved" ? "Confirmed amount" : "Submitted amount"}</dt><dd className="mt-1 text-3xl font-semibold tracking-tight tabular-nums">{status.amount}</dd></div>
          {!isUuid && <div className="border-t border-slate-200 pt-3"><dt className="text-slate-500">Submission reference</dt><dd className="mt-1 break-words font-medium">{status.reference}</dd></div>}
          <div className="border-t border-slate-200 pt-3"><dt className="text-slate-500">Submitted</dt><dd className="mt-1">{status.submittedAt}</dd></div>
          {status.kind === "approved" && status.remaining !== undefined && <div><dt className="text-slate-500">Outstanding balance</dt><dd className="font-semibold">{status.remaining}</dd></div>}
        </dl>
      </aside>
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
    <div className="mx-auto grid w-full max-w-[960px] min-w-0 gap-4 text-[#13262E]">
      <header className="grid gap-3 rounded-xl border border-slate-200 bg-white p-4 sm:px-6">
        {props.brand}
        <div className="flex flex-wrap items-baseline justify-between gap-2"><h1 className="text-lg font-semibold tracking-tight">Direct bank transfer</h1><p className="text-sm text-slate-600">{props.schoolName}</p></div>
        {(props.invoiceReference || props.instalmentReference) && <p className="text-xs text-slate-500">{[props.invoiceReference, props.instalmentReference].filter(Boolean).join(" · ")}</p>}
      </header>
      {props.stale ? <div role="alert" className="rounded-2xl border border-slate-200 bg-white p-8 text-center"><h2 className="mb-2 text-lg font-semibold">Checkout unavailable</h2><p className="text-sm leading-relaxed text-slate-600">{props.stale}</p></div>
        : status ? <TransferStatusCard status={status} />
        : <div className={props.destination ? "grid min-w-0 grid-cols-[minmax(0,1fr)] overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-[0_16px_48px_-24px_rgba(15,23,42,0.35)] md:grid-cols-[minmax(0,1.12fr)_minmax(0,0.88fr)]" : "grid min-w-0 grid-cols-[minmax(0,1fr)] overflow-hidden rounded-2xl border border-slate-200 bg-white"}>
          {props.destination && <section className="order-1 grid min-w-0 content-start gap-5 border-b border-slate-200 bg-[#F7F8F7] p-5 sm:p-8 md:order-2 md:border-b-0 md:border-l" aria-label="Transfer instructions">
            <div className="grid gap-1 border-b border-slate-200 pb-5">
              <span className="text-sm text-muted-foreground">Amount payable</span>
              <strong className="break-words text-3xl font-semibold tracking-tight tabular-nums sm:text-4xl">{props.payable}</strong>
              {props.outstanding !== undefined && <span className="text-sm text-muted-foreground">Invoice outstanding {props.outstanding}</span>}
            </div>
            <div>
              <h2 className="text-lg font-semibold">Send to the school’s bank account</h2>
              <p className="mt-1 text-sm text-muted-foreground">Make the transfer in your banking app. The school will check for the actual credit before recording payment.</p>
            </div>
            <dl className="grid gap-4 rounded-xl border border-slate-200 bg-white p-4 text-sm">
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
          <form className="order-2 grid min-w-0 grid-cols-[minmax(0,1fr)] content-start gap-4 px-3 py-5 min-[360px]:px-5 sm:p-8 md:order-1" onSubmit={submit} aria-busy={busy}>
            <div>
              <p className="mb-2 text-xs font-semibold uppercase tracking-wider text-[#0E5C43]">Transfer confirmation</p><h2 className="text-xl font-semibold tracking-tight">Tell the school about your transfer</h2>
              <p className="mt-1 text-sm text-muted-foreground">Enter what you actually sent, even if it only covers part of the invoice.</p>
            </div>
            {props.previousReference && <label className="flex items-start gap-2 rounded-lg border bg-accent p-3 text-sm">
              <input className="mt-1" type="checkbox" name="previous" required />
              <span>I already transferred to the previous account (reference {props.previousReference}). Do not send another transfer.</span>
            </label>}
            <TransferField title="Amount transferred (₦)"><input className={field} name="amount" inputMode="decimal" required /></TransferField>
            <TransferField title="Payer account name"><input className={field} name="payer" required /></TransferField>
            <TransferField title="Transfer date and time (your local time)"><input className={field + " max-[359px]:px-1"} name="date" type="datetime-local" required /></TransferField>
            <TransferField title="Bank transaction reference (optional)"><input className={field} name="reference" /></TransferField>
            {props.proof && <div className="grid min-w-0 grid-cols-[minmax(0,1fr)] gap-2">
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
