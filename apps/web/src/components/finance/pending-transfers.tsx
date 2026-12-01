"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import type { BankTransferPendingSummaryDto } from "@school-kit/types";
import { apiFetch } from "@/lib/api-client";
import { getPendingTransferCounts } from "@/lib/finance/bank-transfers-api";

export function usePendingTransferCounts(ids: string[]) {
  const key = ids.slice(0, 100).join(",");
  const [data, setData] = useState<{ key: string; counts: Record<string, number> }>();
  useEffect(() => {
    if (!key) return;
    const controller = new AbortController();
    const load = () => {
      void getPendingTransferCounts(key.split(","), controller.signal).then(({ counts }) => {
        if (!controller.signal.aborted) setData({ key, counts });
      }).catch(() => undefined);
    };
    load();
    window.addEventListener("focus", load);
    return () => { controller.abort(); window.removeEventListener("focus", load); };
  }, [key]);
  return data?.key === key ? data.counts : undefined;
}

export function useSchoolPendingTransfers(schoolId?: string) {
  const [summary, setSummary] = useState<{ schoolId: string; count: number }>();
  useEffect(() => {
    if (!schoolId) return;
    let current: AbortController | undefined;
    const load = () => {
      current?.abort();
      const controller = new AbortController();
      current = controller;
      void apiFetch<BankTransferPendingSummaryDto>("/finance/bank-transfers/summary", { signal: controller.signal })
        .then((data) => { if (!controller.signal.aborted) setSummary({ schoolId, count: data.pendingCount }); })
        .catch(() => undefined);
    };
    load();
    window.addEventListener("focus", load);
    return () => { current?.abort(); window.removeEventListener("focus", load); };
  }, [schoolId]);
  return summary && summary.schoolId === schoolId ? summary.count : undefined;
}

export function PendingTransfers({ count, invoiceId }: { count?: number; invoiceId?: string }) {
  if (!count) return null;
  const href = invoiceId ? `/finance/bank-transfers?invoiceId=${encodeURIComponent(invoiceId)}` : "/finance/bank-transfers";
  return <Link href={href} className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-amber-400 bg-amber-50 p-3 text-sm font-medium text-amber-950 dark:border-amber-800 dark:bg-amber-950 dark:text-amber-100">
    <span>{count} {count === 1 ? "bank transfer awaiting verification" : "bank transfers awaiting verification"}</span>
    <span className="underline">Review {count === 1 ? "transfer" : "transfers"}</span>
  </Link>;
}

export function InvoicePendingTransfers({ invoiceId }: { invoiceId: string }) {
  const counts = usePendingTransferCounts([invoiceId]);
  return <PendingTransfers count={counts?.[invoiceId]} invoiceId={invoiceId} />;
}
