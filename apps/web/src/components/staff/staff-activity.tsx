"use client";

import { useEffect, useState } from "react";
import type { StaffActivityResponse } from "@school-kit/types";
import { Button } from "@/components/ui/button";
import { ApiError } from "@/lib/api-client";
import { getStaffActivity } from "@/lib/staff/staff-management-api";

export function StaffActivity({ staffId }: { staffId: string }) {
  const [page, setPage] = useState(1);
  const [result, setResult] = useState<StaffActivityResponse>();
  const [retry, setRetry] = useState(0);
  const [error, setError] = useState<string>();

  useEffect(() => {
    const request = new AbortController();
    setResult(undefined);
    setError(undefined);
    getStaffActivity(staffId, page, request.signal).then(setResult).catch((cause) => {
      if (!request.signal.aborted) setError(cause instanceof ApiError ? cause.message : "Could not load activity.");
    });
    return () => request.abort();
  }, [staffId, page, retry]);

  return (
    <section className="space-y-3">
      <h2 className="font-semibold">Staff activity</h2>
      {error ? (
        <div><p role="alert">{error}</p><Button variant="outline" onClick={() => setRetry(retry + 1)}>Try again</Button></div>
      ) : !result ? <p role="status">Loading activity…</p> : result.data.length === 0 ? (
        <p className="text-sm text-muted-foreground">No staff activity recorded.</p>
      ) : (
        <>
          <ol className="divide-y rounded-lg border bg-card">
            {result.data.map((entry) => (
              <li key={entry.id} className="space-y-1 p-4 text-sm [overflow-wrap:anywhere]">
                <p className="font-semibold">{entry.label}</p>
                <p className="text-muted-foreground">{entry.actor?.displayName ?? "System"} · <time dateTime={entry.at}>{new Date(entry.at).toLocaleString()}</time></p>
                {entry.reason && <p>{entry.reason}</p>}
              </li>
            ))}
          </ol>
          {result.meta.total > result.meta.pageSize && (
            <nav aria-label="Activity pages" className="flex flex-wrap items-center gap-2">
              <Button variant="outline" disabled={page === 1} onClick={() => setPage(page - 1)}>Previous</Button>
              <span className="text-sm">Page {page} of {Math.ceil(result.meta.total / result.meta.pageSize)}</span>
              <Button variant="outline" disabled={page * result.meta.pageSize >= result.meta.total} onClick={() => setPage(page + 1)}>Next</Button>
            </nav>
          )}
        </>
      )}
    </section>
  );
}
