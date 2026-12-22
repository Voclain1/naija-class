// Pure Smart Attendance presentation logic (unit-tested, no DOM/network).
import type {
  PresenceDashboardDto,
  PresenceDashboardGroup,
  PresenceReadIdentity,
} from "@school-kit/types";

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
 * Contract 1.2 read rows carry a server-joined `person` identity. When the
 * server cannot name someone (displayName null) we fall back to a short,
 * stable holder reference — never an unbounded client-side join.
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

export const WEEKDAYS = [
  { value: 1, label: "Mon" }, { value: 2, label: "Tue" },
  { value: 3, label: "Wed" }, { value: 4, label: "Thu" },
  { value: 5, label: "Fri" }, { value: 6, label: "Sat" },
  { value: 7, label: "Sun" },
] as const;

export function isMobileCredential(credential: string): boolean {
  return /^sk-presence:v1:[A-Za-z0-9_-]{43}$/.test(credential.trim());
}

/** Display name for a named read row, else the short holder reference. */
export function personLabel(
  person: PresenceReadIdentity | null | undefined,
  holderId: string,
): string {
  return person?.displayName?.trim() || shortHolderId(holderId);
}

/** Class level/arm for students, staff roles for staff; "" when unknown. */
export function personContext(
  person: PresenceReadIdentity | null | undefined,
): string {
  if (!person) return "";
  const parts = [
    person.classLevel?.name,
    person.classArm?.name,
    ...person.staffRoles.map((role) => role.name),
  ].filter((part): part is string => Boolean(part?.trim()));
  return parts.join(" · ");
}

/** Page-local search: name, class/roles, or holder reference. */
export function matchesPersonSearch(
  person: PresenceReadIdentity | null | undefined,
  holderId: string,
  search: string,
): boolean {
  const needle = search.trim().toLowerCase();
  if (!needle) return true;
  return [person?.displayName ?? "", personContext(person), holderId]
    .join(" ")
    .toLowerCase()
    .includes(needle);
}

const ZERO_GROUP = (kind: "STUDENT" | "STAFF"): PresenceDashboardGroup => ({
  kind,
  checkedIn: 0,
  inside: 0,
  late: 0,
  completedMinutes: 0,
  missingCheckout: 0,
  reviewRequired: 0,
});

/** Dashboard group for a kind; a missing/empty group reads as zeros. */
export function dashboardGroup(
  dashboard: PresenceDashboardDto | null | undefined,
  kind: "STUDENT" | "STAFF",
): PresenceDashboardGroup {
  return dashboard?.groups.find((group) => group.kind === kind) ?? ZERO_GROUP(kind);
}
