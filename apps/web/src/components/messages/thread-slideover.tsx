"use client";

// Messages slideover (wave 5): one conversation — including a flagged
// safeguarding conversation from the Flagged box — over the inbox list,
// without losing the box, scroll place or filters behind it. The panel
// lazy-loads GET /messages/:id, the same server-gated read as the full
// thread page: participants and overseers (messages.oversee) only, a
// reported person excluded exactly as the server already decides, and
// the flag reason / safeguarding-word marks present only where that
// response carries them (owner and admins). Nothing here widens who can
// see a conversation, and no health or payroll fact is loaded. Read-only:
// reply, pass on, flag and clear-flag stay on the full conversation,
// linked from the footer, with their existing gates and confirmations.

import { Loader2 } from "lucide-react";
import Link from "next/link";
import { useCallback, useEffect, useRef, useState } from "react";

import {
  formatSickbayDay,
  formatSickbayTime,
  type StaffMessageThreadDto,
} from "@school-kit/types";

import { MessagePhotos } from "@/components/messages/thread-view";
import { DetailSlideover } from "@/components/shared/detail-slideover";
import { InlineAlert } from "@/components/shared/inline-alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { ApiError } from "@/lib/api-client";
import { getMessageThread } from "@/lib/messages/messages-api";
import { adjacentId, positionLabel } from "@/lib/slideover/detail-slideover";

const RELATIONSHIP: Record<string, string> = {
  FATHER: "Father",
  MOTHER: "Mother",
  GUARDIAN: "Guardian",
  UNCLE: "Uncle",
  AUNT: "Aunt",
  GRANDPARENT: "Grandparent",
  SIBLING: "Sibling",
  OTHER: "Other",
};

export function ThreadSlideover({
  threadId,
  basePath,
  ids,
  onClose,
  onStep,
}: {
  threadId: string;
  basePath: string;
  /** Ids in the current inbox box, for Prev/Next and position. */
  ids: readonly string[];
  onClose: () => void;
  onStep: (id: string) => void;
}) {
  const [thread, setThread] = useState<StaffMessageThreadDto | null>(null);
  const [error, setError] = useState<string | null>(null);
  // Stale-response guard: Prev/Next can change the conversation while a
  // fetch is in flight; only the latest request may paint, and the
  // previous conversation is cleared so it never shows under a new id.
  const loadSeq = useRef(0);

  const load = useCallback(async () => {
    const seq = ++loadSeq.current;
    setError(null);
    try {
      const detail = await getMessageThread(threadId);
      if (loadSeq.current !== seq || detail.id !== threadId) return;
      setThread(detail);
    } catch (e) {
      if (loadSeq.current !== seq) return;
      setThread(null);
      setError(
        e instanceof ApiError
          ? e.status === 404
            ? "This conversation could not be found, or it is not one you can see."
            : e.message
          : "Could not load this conversation. Try again.",
      );
    }
  }, [threadId]);

  useEffect(() => {
    setThread(null);
    void load();
  }, [load]);

  const current = thread && thread.id === threadId ? thread : null;
  const prev = adjacentId(ids, threadId, -1);
  const next = adjacentId(ids, threadId, 1);

  return (
    <DetailSlideover
      label="Conversation detail"
      eyebrow={current?.flag ? "Flagged conversation" : "Conversation"}
      title={current ? current.subject : "Conversation"}
      subtitle={
        current
          ? `To ${current.addressedTo.join(", then ")}${current.handledBy ? ` · ${current.handledBy} is handling it` : ""}`
          : "Loading…"
      }
      status={
        current ? (
          <span className="flex flex-wrap gap-2">
            <Badge variant={current.status === "OPEN" ? "success" : "muted"}>
              {current.status === "OPEN" ? "Open" : "Closed"}
            </Badge>
            {current.flag ? (
              <Badge variant="warning">Flagged: {current.flag.label}</Badge>
            ) : null}
          </span>
        ) : null
      }
      position={positionLabel(ids, threadId)}
      onPrev={prev ? () => onStep(prev) : null}
      onNext={next ? () => onStep(next) : null}
      prevLabel="Previous conversation"
      nextLabel="Next conversation"
      onClose={onClose}
      footer={
        <div className="space-y-2">
          <Button asChild className="w-full">
            <Link href={`${basePath}/${threadId}`}>
              Open full conversation
            </Link>
          </Button>
          <p className="text-center text-xs text-muted-foreground">
            Reply, pass on and flag actions are in the full conversation.
          </p>
        </div>
      }
    >
      {error ? (
        <div className="space-y-3">
          <InlineAlert tone="destructive">{error}</InlineAlert>
          <Button type="button" variant="outline" onClick={() => void load()}>
            Try again
          </Button>
        </div>
      ) : !current ? (
        <p className="flex items-center gap-2 text-sm text-muted-foreground">
          <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />{" "}
          Loading conversation…
        </p>
      ) : (
        <div className="space-y-6 text-sm">
          {/* Only where the gated response carries a flag: for an ordinary
              participant this section is absent, not locked. */}
          {current.flag ? (
            <section
              aria-label="Flagged"
              className="space-y-2 rounded-md bg-amber-50 p-4 text-amber-950 dark:bg-amber-950/30 dark:text-amber-100"
            >
              <p className="font-medium">
                Flagged: {current.flag.label} ·{" "}
                {formatSickbayDay(current.flag.at)}
              </p>
              {current.flag.note ? (
                <p className="whitespace-pre-wrap break-words">
                  &ldquo;{current.flag.note}&rdquo;
                </p>
              ) : null}
              <p>
                The owner and admins can see this conversation until the flag
                is cleared in the full conversation. It is kept past the
                two-year deletion while flagged.
              </p>
            </section>
          ) : null}

          <section
            aria-label="The family"
            className="grid gap-3 rounded-md border bg-card p-4 sm:grid-cols-2"
          >
            <div className="min-w-0">
              <p className="text-xs uppercase tracking-wide text-muted-foreground">
                Parent
              </p>
              <p className="break-words">
                {current.guardian.name} (
                {RELATIONSHIP[current.guardian.relationship] ??
                  current.guardian.relationship}
                ) ·{" "}
                <a
                  href={`tel:${current.guardian.phone}`}
                  className="text-primary hover:underline"
                >
                  {current.guardian.phone}
                </a>
              </p>
            </div>
            <div className="min-w-0">
              <p className="text-xs uppercase tracking-wide text-muted-foreground">
                About
              </p>
              <p className="break-words">
                {current.child
                  ? `${current.child.name}${current.child.className ? `, ${current.child.className}` : ""}`
                  : "General"}
              </p>
            </div>
          </section>

          <ul className="flex flex-col gap-3" aria-label="Messages">
            {current.messages.map((m) => {
              // safeguardingMessageIds is populated by the server for the
              // owner and admins only; everyone else gets an empty list.
              const safeguarding = current.safeguardingMessageIds.includes(
                m.id,
              );
              return (
                <li
                  key={m.id}
                  className={[
                    "flex max-w-[92%] min-w-0 flex-col gap-1 rounded-lg p-3",
                    m.writtenBy ? "self-end" : "self-start border",
                    safeguarding
                      ? "bg-amber-50 dark:bg-amber-950/30"
                      : m.writtenBy
                        ? "bg-primary/10"
                        : "bg-card",
                  ].join(" ")}
                >
                  {safeguarding ? (
                    <span className="text-xs font-medium text-amber-900 dark:text-amber-200">
                      Safeguarding word
                    </span>
                  ) : null}
                  <span className="break-words text-xs font-medium text-muted-foreground">
                    {m.author}
                    {m.writtenBy && !m.author.startsWith(m.writtenBy)
                      ? ` (written by ${m.writtenBy})`
                      : ""}{" "}
                    · {formatSickbayDay(m.sentAt)}{" "}
                    {formatSickbayTime(m.sentAt)}
                  </span>
                  {m.body ? (
                    <p className="whitespace-pre-wrap break-words">{m.body}</p>
                  ) : null}
                  <MessagePhotos images={m.images} />
                </li>
              );
            })}
          </ul>

          {current.passes.length > 0 ? (
            <p className="break-words text-xs text-muted-foreground">
              {current.passes
                .map(
                  (p) =>
                    `Passed to ${p.to} by ${p.by} on ${formatSickbayDay(p.at)}.`,
                )
                .join(" ")}
            </p>
          ) : null}
          {current.status === "CLOSED" ? (
            <p className="rounded-md bg-muted p-3">
              Closed
              {current.closedAt
                ? ` on ${formatSickbayDay(current.closedAt)}`
                : ""}
              . The parent can start a new conversation.
            </p>
          ) : null}
        </div>
      )}
    </DetailSlideover>
  );
}
