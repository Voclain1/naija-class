"use client";

import Link from "next/link";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { Suspense, useEffect, useState } from "react";

import { formatSickbayDay, formatSickbayTime, type StaffMessageListDto } from "@school-kit/types";

import { ThreadSlideover } from "@/components/messages/thread-slideover";
import { useSlideoverParam } from "@/components/shared/detail-slideover";
import { InlineAlert } from "@/components/shared/inline-alert";
import { Button } from "@/components/ui/button";
import { ApiError } from "@/lib/api-client";
import { hasPermission } from "@/lib/auth/has-permission";
import { useAuth } from "@/lib/auth/use-auth";
import { listMessages, type MessageBox } from "@/lib/messages/messages-api";
import { slideoverUrl } from "@/lib/slideover/detail-slideover";

// Phase 9 / CP8.1 — the conversations addressed or passed to this member of
// staff, and only those (docs/modules/phase-9.md §17.8). Open first; unread
// ones tinted and labelled "New", never a coloured edge.
//
// CP8.2: the owner and admins also have "Flagged": conversations a parent
// reported, a member of staff flagged, or that contain a safeguarding word.

export function InboxList({ basePath }: { basePath: string }) {
  // useSearchParams (the ?thread= slideover deep link) needs a Suspense
  // boundary on both the admin and teacher messages pages.
  return (
    <Suspense fallback={null}>
      <InboxListInner basePath={basePath} />
    </Suspense>
  );
}

function InboxListInner({ basePath }: { basePath: string }) {
  const { permissions } = useAuth();
  const canStart = hasPermission(permissions, "messages.start");
  const canOversee = hasPermission(permissions, "messages.oversee");
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();
  // Row click opens the conversation slideover over this inbox
  // (?thread=<id>): the box and scroll stay put, Back closes the panel,
  // Prev/Next steps within this box. The full thread page is one tap
  // inside it. Flagged rows reach only messages.oversee holders, exactly
  // as the list and thread reads already gate them on the server.
  const slideover = useSlideoverParam("thread");
  // The dashboard's "Flagged conversations" links to ?box=FLAGGED.
  const boxParam = searchParams.get("box");
  const [box, setBoxState] = useState<MessageBox>(
    boxParam === "FLAGGED" || boxParam === "CLOSED" ? boxParam : "OPEN",
  );
  const [data, setData] = useState<StaffMessageListDto | null>(null);
  const [error, setError] = useState<string | null>(null);

  // Keep the box in the URL so a refresh or a shared ?thread= link
  // reopens in the same box the conversation was opened from.
  function setBox(next: MessageBox) {
    setBoxState(next);
    router.replace(
      slideoverUrl(
        pathname,
        searchParams.toString(),
        "box",
        next === "OPEN" ? null : next,
      ),
      { scroll: false },
    );
  }

  useEffect(() => {
    setError(null);
    let live = true;
    setData(null);
    listMessages(box)
      .then((d) => live && setData(d))
      .catch((e: unknown) => live && setError(e instanceof ApiError ? e.message : "Could not load messages."));
    return () => {
      live = false;
    };
  }, [box]);

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap gap-2" role="group" aria-label="Conversations">
          <Button size="sm" variant={box === "OPEN" ? "default" : "outline"} aria-pressed={box === "OPEN"} onClick={() => setBox("OPEN")}>
            Open{data && box === "OPEN" && data.unread > 0 ? ` (${data.unread} new)` : ""}
          </Button>
          <Button size="sm" variant={box === "CLOSED" ? "default" : "outline"} aria-pressed={box === "CLOSED"} onClick={() => setBox("CLOSED")}>
            Closed
          </Button>
          {canOversee && (
            <Button size="sm" variant={box === "FLAGGED" ? "default" : "outline"} aria-pressed={box === "FLAGGED"} onClick={() => setBox("FLAGGED")}>
              Flagged
            </Button>
          )}
        </div>
        {canStart && (
          <Button size="sm" variant="outline" asChild>
            <Link href={`${basePath}/new`}>Write to a parent</Link>
          </Button>
        )}
      </div>
      {error && <InlineAlert>{error}</InlineAlert>}
      {!data ? (
        <p className="text-sm text-muted-foreground">Loading…</p>
      ) : data.items.length === 0 ? (
        <p className="text-sm text-muted-foreground">{box === "OPEN" ? "No open conversations." : box === "CLOSED" ? "No closed conversations." : "No flagged conversations."}</p>
      ) : (
        <ul className="divide-y rounded-md border bg-card">
          {data.items.map((t) => (
            <li key={t.id} className={t.flag ? "bg-amber-50 dark:bg-amber-950/30" : t.unread ? "bg-primary/5" : undefined}>
              <button
                type="button"
                onClick={() => slideover.open(t.id)}
                aria-label={`Open conversation: ${t.subject}`}
                className="flex w-full flex-wrap items-start justify-between gap-2 p-3 text-left text-sm hover:bg-muted/40"
              >
                <div className="min-w-0">
                  <p className="flex flex-wrap items-center gap-2">
                    <span className="break-words font-medium">{t.subject}</span>
                    {t.unread && <span className="rounded-full bg-primary/10 px-2 py-0.5 text-xs font-medium text-primary">New</span>}
                    {t.flag && (
                      <span className="rounded-full bg-amber-100 px-2 py-0.5 text-xs font-medium text-amber-900 dark:bg-amber-900/40 dark:text-amber-200">
                        Flagged: {t.flag.label}
                      </span>
                    )}
                  </p>
                  <p className="break-words text-muted-foreground">{t.withLabel}</p>
                  <p className="break-words text-xs text-muted-foreground">
                    To {t.addressedTo.join(", then ")}
                    {t.handledBy ? ` · ${t.handledBy} is handling it` : ""}
                  </p>
                </div>
                <div className="text-right text-xs text-muted-foreground">
                  <p>{formatSickbayDay(t.lastMessageAt)}</p>
                  <p>{formatSickbayTime(t.lastMessageAt)}</p>
                  <p>{t.lastMessageBy === "GUARDIAN" ? "Parent wrote last" : "School wrote last"}</p>
                </div>
              </button>
            </li>
          ))}
        </ul>
      )}
      {slideover.selectedId ? (
        <ThreadSlideover
          key={slideover.selectedId}
          threadId={slideover.selectedId}
          basePath={basePath}
          ids={(data?.items ?? []).map((t) => t.id)}
          onClose={slideover.close}
          onStep={slideover.step}
        />
      ) : null}
    </div>
  );
}
