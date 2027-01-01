"use client";

// Wave 11 (parent): one school notice as a bottom sheet, from the
// announcements list the guardian already loaded. No new read: the sheet
// renders the same AnnouncementFeedItemDto the list carries, so audience
// and read-state stay exactly as the server decided. Marking read is
// unchanged — the list page still marks items read on view, as before;
// opening a sheet neither adds nor removes that behaviour.

import type { AnnouncementFeedItemDto } from "@school-kit/types";

import { BottomSheet } from "@/components/bottom-sheet";
import { adjacentId, positionLabel } from "@/lib/bottom-sheet";

function when(value: string | Date): string {
  return new Date(value).toLocaleString("en-NG", {
    day: "numeric",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

export function AnnouncementBottomSheet({
  item,
  ids,
  onClose,
  onStep,
}: {
  item: AnnouncementFeedItemDto;
  ids: readonly string[];
  onClose: () => void;
  onStep: (id: string) => void;
}) {
  const prev = adjacentId(ids, item.id, -1);
  const next = adjacentId(ids, item.id, 1);
  return (
    <BottomSheet
      label="School notice"
      eyebrow="From the school"
      title={item.title}
      subtitle={when(item.createdAt)}
      status={
        <>
          {item.urgent ? (
            <span className="rounded-full bg-destructive/10 px-2.5 py-1 text-xs font-semibold text-destructive">
              Urgent
            </span>
          ) : null}
          {item.readAt === null ? (
            <span className="rounded-full bg-primary/10 px-2.5 py-1 text-xs font-semibold text-primary">
              New
            </span>
          ) : null}
        </>
      }
      position={positionLabel(ids, item.id)}
      onPrev={prev ? () => onStep(prev) : null}
      onNext={next ? () => onStep(next) : null}
      prevLabel="Previous notice"
      nextLabel="Next notice"
      onClose={onClose}
    >
      <p className="whitespace-pre-wrap break-words text-[15px] leading-relaxed">
        {item.body}
      </p>
    </BottomSheet>
  );
}
