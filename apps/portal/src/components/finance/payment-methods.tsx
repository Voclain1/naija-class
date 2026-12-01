"use client";

import type { ReactNode } from "react";
import Image from "next/image";

export function CheckoutBrand() {
  return <div className="flex items-center justify-between gap-3">
    <div className="flex items-center gap-2">
      <Image src="/brand/schoolkit-icon.png" alt="" width={30} height={30} />
      <span className="text-lg font-semibold tracking-tight text-[#13262E]">school<span className="text-[#0E5C43]">kit</span></span>
    </div>
    <span className="inline-flex items-center gap-1.5 text-xs font-medium text-slate-600">
      <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.7" aria-hidden="true"><rect x="5" y="10" width="14" height="11" rx="2"/><path d="M8 10V7a4 4 0 0 1 8 0v3"/></svg>
      Secure checkout
    </span>
  </div>;
}

export function PaymentMethods({ school, amount, reference, children }: {
  school?: string; amount: string; reference?: string; children: ReactNode;
}) {
  return <section aria-label="Choose payment method" className="mx-auto grid w-full min-w-0 max-w-[960px] overflow-hidden rounded-2xl border border-slate-200 bg-white text-[#13262E] shadow-[0_16px_48px_-24px_rgba(15,23,42,0.35)] md:grid-cols-[1.12fr_0.88fr]">
    <div className="order-2 grid content-start gap-6 p-5 sm:p-8 md:order-1 md:p-10">
      <div className="hidden md:block"><CheckoutBrand /></div>
      <header className="space-y-1.5">
        <h2 className="text-xl font-semibold tracking-tight sm:text-2xl">Choose how to pay</h2>
        <p className="text-sm leading-relaxed text-slate-600">Select your preferred payment method.</p>
      </header>
      <div className="grid gap-3">{children}</div>
      <p className="text-xs leading-relaxed text-slate-500">SchoolKit never asks for your banking password or PIN.</p>
    </div>
    <aside className="order-1 grid content-start gap-5 border-b border-slate-200 bg-[#F7F8F7] p-5 sm:p-8 md:order-2 md:border-b-0 md:border-l md:p-10" aria-label="Payment summary">
      <div className="md:hidden"><CheckoutBrand /></div>
      <div className="space-y-2">
        <p className="text-xs font-semibold uppercase tracking-wider text-slate-500">Payment summary</p>
        {school && <p className="text-sm font-medium leading-snug">{school}</p>}
        <p className="pt-1 text-3xl font-semibold tracking-tight tabular-nums text-[#13262E] sm:text-4xl">{amount}</p>
        <p className="text-xs text-slate-500">Amount to pay</p>
      </div>
      {reference && <div className="border-t border-slate-200 pt-4 text-sm leading-relaxed text-slate-600">{reference}</div>}
      <div className="hidden border-t border-slate-200 pt-4 text-xs leading-relaxed text-slate-500 md:block">Payments are recorded against your school invoice.</div>
    </aside>
  </section>;
}

export function PaymentMethodCard({ method, href, onClick, disabled, label }: {
  method: "paystack" | "transfer"; href?: string; onClick?: () => void; disabled?: boolean; label?: string;
}) {
  const isTransfer = method === "transfer";
  const title = label ?? (isTransfer ? "Direct bank transfer" : "Pay with Paystack");
  const style = "flex min-h-[78px] w-full items-center gap-3 rounded-xl border border-slate-200 bg-white p-3.5 text-left text-[#13262E] transition-colors hover:border-[#0E5C43] hover:bg-[#F7FAF8] focus-visible:outline-2 focus-visible:outline-[#0E5C43] disabled:opacity-50";
  const content = <>
    <span className={isTransfer ? "grid size-11 shrink-0 place-items-center rounded-xl bg-[#E8F3ED] text-[#0E5C43]" : "grid size-11 shrink-0 place-items-center rounded-xl bg-[#EDF7FC] text-[#087FA9]"} aria-hidden="true">
      <svg viewBox="0 0 24 24" width="23" height="23" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
        {isTransfer ? <><path d="m3 9 9-5 9 5M4 20h16M6 10v7m6-7v7m6-7v7"/></> : <><rect x="3" y="5" width="18" height="14" rx="3"/><path d="M3 10h18M7 15h4"/></>}
      </svg>
    </span>
    <span className="min-w-0 flex-1">
      <span className="block text-sm font-semibold">{title}</span>
      <span className="mt-1 block text-xs leading-relaxed text-slate-600">{isTransfer ? "Transfer to the school’s account for verification." : "Continue to Paystack’s secure payment page."}</span>
    </span>
    <svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" strokeWidth="1.7" className="shrink-0 text-slate-400" aria-hidden="true"><path d="m9 6 6 6-6 6"/></svg>
  </>;
  return href ? <a aria-label={title} className={style} href={href} rel="noreferrer">{content}</a>
    : <button aria-label={title} type="button" className={style} disabled={disabled} onClick={onClick}>{content}</button>;
}
