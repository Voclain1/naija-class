import type { PresenceDay, PresenceEvent } from "@school-kit/db";

const LAGOS_OFFSET_MINUTES = 60;

export function lagosMinute(date: Date): number {
  return (date.getUTCHours() * 60 + date.getUTCMinutes() + LAGOS_OFFSET_MINUTES) % 1440;
}

export function foldVisits(events: Pick<PresenceEvent, "id" | "referenceId" | "action" | "capturedAt">[]) {
  const voided = new Set(events.filter((event) => event.action === "VOID").map((event) => event.referenceId));
  let firstIn: Date | null = null;
  let lastOut: Date | null = null;
  let openSince: Date | null = null;
  let completedMs = 0;
  let reviewRequired = false;
  for (const event of events) {
    if (event.action === "VOID" || voided.has(event.id)) continue;
    if (event.action === "IN" && !openSince) {
      firstIn ??= event.capturedAt;
      openSince = event.capturedAt;
    } else if (event.action === "OUT" && openSince) {
      completedMs += event.capturedAt.getTime() - openSince.getTime();
      lastOut = event.capturedAt;
      openSince = null;
    } else {
      reviewRequired = true;
    }
  }
  return { firstIn, lastOut, openSince, completedMinutes: Math.floor(completedMs / 60_000), reviewRequired };
}

export function lateMinutes(row: PresenceDay): number | null {
  if (!row.firstIn || row.arrivalCutoff === null) return null;
  if (row.shiftEnd) {
    const cutoff = +row.schoolDay + (row.arrivalCutoff - LAGOS_OFFSET_MINUTES) * 60_000;
    return Math.max(0, Math.floor((+row.firstIn - cutoff) / 60_000));
  }
  return Math.max(0, lagosMinute(row.firstIn) - row.arrivalCutoff);
}
