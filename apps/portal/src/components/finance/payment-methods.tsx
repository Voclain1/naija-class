"use client";

import type { ReactNode } from "react";
import { BrandHeading } from "@/components/brand-mark";

export function PaymentMethods({ school, amount, reference, children }: {
  school?: string; amount: string; reference?: string; children: ReactNode;
}) {
  return <section aria-label="Payment methods" className="grid min-w-0 gap-4 rounded-2xl border border-[#0E5C43]/20 bg-[#F7F5EF] p-4 text-[#0E5C43] shadow-sm sm:p-6">
    <BrandHeading tagline="Payments" />
    <header className="grid gap-2">
      <p className="flex items-center gap-2 text-xs font-semibold"><span className="size-2 rounded-full bg-[#E0A52E]" aria-hidden /> Secure checkout</p>
      {school && <p className="text-sm font-medium">{school}</p>}
      <h2 className="text-2xl font-bold tracking-tight">Choose how to pay</h2>
      <p className="text-3xl font-semibold tabular-nums">{amount}</p>
      {reference && <p className="break-all text-sm">{reference}</p>}
    </header>
    <div className="grid gap-2">{children}</div>
  </section>;
}

export function PaymentMethodCard({ method, href, onClick, disabled, label }: {
  method: "paystack" | "transfer"; href?: string; onClick?: () => void; disabled?: boolean; label?: string;
}) {
  const isTransfer = method === "transfer";
  const title = label ?? (isTransfer ? "Direct bank transfer" : "Pay with Paystack");
  const style = "flex min-h-14 w-full items-center gap-3 rounded-xl border border-[#0E5C43]/20 bg-white p-3 text-left text-[#0E5C43] hover:border-[#3FB68B] focus-visible:outline-2 focus-visible:outline-[#0E5C43] disabled:opacity-50";
  const content = <>
    <span className="grid size-9 shrink-0 place-items-center rounded-lg bg-[#F7F5EF] font-semibold" aria-hidden>{isTransfer ? "₦" : <span className="h-3 w-5 rounded-sm border border-current bg-gradient-to-b from-transparent via-current to-transparent" />}</span>
    <span className="min-w-0 flex-1">
      <span className="block font-semibold">{title}</span>
      <span className="block text-xs">{isTransfer ? "Send to the school’s account, then report your transfer." : "Continue to the school’s online payment provider."}</span>
    </span>
    <span aria-hidden>→</span>
  </>;
  return href ? <a aria-label={title} className={style} href={href} rel="noreferrer">{content}</a>
    : <button aria-label={title} type="button" className={style} disabled={disabled} onClick={onClick}>{content}</button>;
}
