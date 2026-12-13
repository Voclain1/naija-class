// Pure Smart Attendance presentation logic (unit-tested, no DOM/network).
import type { PresenceDayDto } from "@school-kit/types";

/** School day in Africa/Lagos as YYYY-MM-DD. */
export function todayLagos(now: Date = new Date()): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Africa/Lagos", year: "numeric", month: "2-digit", day: "2-digit",
  }).format(now);
}

export function formatTimeLagos(iso: string | null): string {
  if (!iso) return "—";
  return new Intl.DateTimeFormat("en-NG", {
    timeZone: "Africa/Lagos", hour: "numeric", minute: "2-digit", hour12: true,
  }).format(new Date(iso));
}

export function formatMinutes(minutes: number | null): string {
  if (minutes === null) return "—";
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return rest ? `${hours}h ${rest}m` : `${hours}h`;
}

/** Minutes after Lagos midnight <-> HH:MM for policy/schedule inputs. */
export function minutesToTime(minutes: number): string {
  const h = Math.floor(minutes / 60).toString().padStart(2, "0");
  const m = (minutes % 60).toString().padStart(2, "0");
  return `${h}:${m}`;
}
export function timeToMinutes(value: string): number | null {
  const match = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(value);
  if (!match) return null;
  return Number(match[1]) * 60 + Number(match[2]);
}

/**
 * Days/events DTOs carry holderId only (no display name in contract 1.1;
 * permission-scoped display fields are a Codex follow-up). Show a short,
 * stable reference — never an unbounded client-side join.
 */
export function shortHolderId(holderId: string): string {
  return holderId.length > 8 ? `…${holderId.slice(-6)}` : holderId;
}

export function outcomeLabel(outcome: string): string {
  switch (outcome) {
    case "RECORDED": return "Recorded";
    case "ALREADY_IN": return "Already in";
    case "NO_OPEN_VISIT": return "No open visit";
    case "CORRECTED": return "Corrected";
    default: return outcome;
  }
}

export type ScanFeedbackTone = "success" | "duplicate" | "warning" | "error";
export function scanFeedback(outcome: string, direction: "IN" | "OUT"): {
  tone: ScanFeedbackTone; title: string; detail: string;
} {
  if (outcome === "RECORDED") {
    return {
      tone: "success",
      title: direction === "IN" ? "Checked in" : "Checked out",
      detail: "Attendance recorded by the server.",
    };
  }
  if (outcome === "ALREADY_IN") {
    return {
      tone: "duplicate", title: "Already checked in",
      detail: "This person already has an open visit. No second arrival was recorded.",
    };
  }
  if (outcome === "NO_OPEN_VISIT") {
    return {
      tone: "warning", title: "No open visit",
      detail: "There is no recorded arrival to check out from. A supervisor can review this.",
    };
  }
  return { tone: "error", title: "Not recorded", detail: "Please try again or ask a supervisor." };
}

export interface DaySummary {
  total: number; present: number; open: number; late: number;
  missingCheckout: number; reviewRequired: number; completedMinutes: number;
}
/** Bounded-page summary; callers must label it with page size + as-of time. */
export function summarizeDays(days: PresenceDayDto[]): DaySummary {
  return {
    total: days.length,
    present: days.filter((d) => d.firstIn !== null).length,
    open: days.filter((d) => d.openSince !== null).length,
    late: days.filter((d) => (d.lateMinutes ?? 0) > 0).length,
    missingCheckout: days.filter((d) => d.missingCheckout).length,
    reviewRequired: days.filter((d) => d.reviewRequired).length,
    completedMinutes: days.reduce((sum, d) => sum + d.completedMinutes, 0),
  };
}

export const WEEKDAYS = [
  { value: 1, label: "Mon" }, { value: 2, label: "Tue" },
  { value: 3, label: "Wed" }, { value: 4, label: "Thu" },
  { value: 5, label: "Fri" }, { value: 6, label: "Sat" },
  { value: 7, label: "Sun" },
] as const;

export function isMobileCredential(credential: string): boolean {
  return /^sk-presence:v1:[A-Za-z0-9_-]{43}$/.test(credential.trim());
}

export function csvCell(value: string | number | null): string {
  const text = value === null ? "" : String(value);
  return /[",\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}
