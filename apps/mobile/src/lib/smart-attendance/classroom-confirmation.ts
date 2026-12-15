// Classroom confirmation feedback (Smart Attendance Phase 2).
//
// Pure copy/selection logic for the classroom screen, kept out of the
// component so every server outcome and error code has a tested, honest
// message. Nothing here calls a student confirmed before the server does:
// CONFIRMED and ALREADY_CONFIRMED are the only success-toned outcomes, and
// a network failure says plainly that nothing was recorded yet and the
// same request can be retried safely (the idempotency id is retained by
// the screen until the server answers).

import { ApiError, ApiNetworkError } from "../api/client";
import type {
  ClassroomConfirmResult,
  PresenceClassroomStudent,
} from "./api";

export type FeedbackTone = "info" | "warning" | "danger";

export interface Feedback {
  tone: FeedbackTone;
  text: string;
  /** True only when the server has the student confirmed in class. */
  confirmed: boolean;
}

const REASON_COPY: Record<string, string> = {
  CARD_REVOKED: "That card has been cancelled. The student needs a replacement card from the school office.",
  CARD_REPLACED: "That is an old card — it was replaced. Ask for the student's current card.",
  CARD_EXPIRED: "That card is for a finished school session and has expired.",
  CARD_NOT_STUDENT: "That is a staff card, not a student card.",
  STUDENT_INACTIVE: "That student is no longer active at this school, so classroom attendance cannot be confirmed.",
  WRONG_CLASS: "That student is not in this class. Check the class on the card and send them to their own classroom.",
  NOT_ON_ROSTER: "That student is not on this class register for today.",
};

export function describeConfirmResult(result: ClassroomConfirmResult): Feedback {
  const name = result.student?.displayName ?? "This student";
  switch (result.outcome) {
    case "CONFIRMED":
      return {
        tone: "info",
        confirmed: true,
        text: result.replayed
          ? `${name} was already recorded from that scan — confirmed in class.`
          : `Confirmed in class: ${name}.`,
      };
    case "ALREADY_CONFIRMED":
      return {
        tone: "warning",
        confirmed: true,
        text: `${name} is already confirmed in class${result.classroomStatus === "LATE" ? " (marked late)" : ""}. Nothing was changed.`,
      };
    case "CONFLICT":
      return {
        tone: "danger",
        confirmed: false,
        text: `${name} is marked ${result.classroomStatus === "EXCUSED" ? "excused" : "absent"} in the register, so this was not confirmed over it. Correct the register if that mark is wrong.`,
      };
    case "REJECTED":
      return {
        tone: "danger",
        confirmed: false,
        text: `${name}: ${REASON_COPY[result.reason ?? ""] ?? "That card could not confirm classroom attendance."}`,
      };
    default:
      return {
        tone: "warning",
        confirmed: false,
        text: "The server answered with an outcome this app does not recognise. Refresh the class list before scanning again.",
      };
  }
}

export function describeConfirmError(error: unknown): Feedback {
  if (error instanceof ApiNetworkError) {
    return {
      tone: "warning",
      confirmed: false,
      text: "No connection — nothing was confirmed yet. When the network returns, retry: the same request is sent again safely and cannot confirm twice.",
    };
  }
  if (error instanceof ApiError) {
    switch (error.code) {
      case "CLASSROOM_CARD_INVALID":
        return { tone: "danger", confirmed: false, text: "That QR code is not a SchoolKit ID card." };
      case "CLASSROOM_CARD_WRONG_SCHOOL":
        return { tone: "danger", confirmed: false, text: "That card belongs to another school." };
      case "CLASSROOM_IDEMPOTENCY_CONFLICT":
        return {
          tone: "danger",
          confirmed: false,
          text: "That request was already used for a different confirmation. Scan again to start a fresh one.",
        };
      case "CLASSROOM_SCAN_DAY":
        return {
          tone: "warning",
          confirmed: false,
          text: "A card scan confirms today's attendance only. Use quick roster or the register for another day.",
        };
      case "PRESENCE_DISABLED":
        return {
          tone: "warning",
          confirmed: false,
          text: "Smart Attendance is not switched on for this school yet. The class register still works as usual.",
        };
      case "FORBIDDEN":
        return {
          tone: "danger",
          confirmed: false,
          text: "Only the form teacher can confirm classroom attendance for this class.",
        };
      case "NOT_FOUND":
        return {
          tone: "danger",
          confirmed: false,
          text: "This class is not available to you for classroom confirmation.",
        };
      default:
        return { tone: "danger", confirmed: false, text: error.message };
    }
  }
  return {
    tone: "danger",
    confirmed: false,
    text: "Something went wrong and nothing was confirmed. Try again.",
  };
}

/** Students a quick-roster batch may still confirm: unmarked only. Already
 *  marked students (present, late, absent, excused) are shown, never
 *  silently re-confirmed or overwritten by a bulk action. */
export function selectableStudents(students: PresenceClassroomStudent[]): PresenceClassroomStudent[] {
  return students.filter((s) => s.classroomStatus === null);
}

export function toggleSelection(selected: ReadonlySet<string>, studentId: string): Set<string> {
  const next = new Set(selected);
  if (next.has(studentId)) next.delete(studentId);
  else next.add(studentId);
  return next;
}

/** Select-all means every still-unmarked student — and only after the
 *  teacher taps it and reviews the names. Opening the roster selects no one. */
export function selectAllUnmarked(students: PresenceClassroomStudent[]): Set<string> {
  return new Set(selectableStudents(students).map((s) => s.studentId));
}

export function sourceLabel(source: PresenceClassroomStudent["confirmationSource"]): string | null {
  switch (source) {
    case "STUDENT_QR":
      return "by QR card";
    case "QUICK_ROSTER":
      return "by quick roster";
    case "MANUAL_REGISTER":
      return "in the register";
    default:
      return null;
  }
}
