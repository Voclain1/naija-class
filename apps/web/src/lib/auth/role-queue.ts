import { hasPermission } from "./has-permission";

// Role queue homes (delegated staff): HOD, Exam Officer, Guidance
// Counsellor and Secretary land on their queue page (home-route.ts);
// this is the "your queue" strip at the top of that page — the few
// places their duty actually works, in duty order, permission-filtered
// so a card never leads to a page the API would refuse. Someone holding
// two duties gets both sets, deduped by href. Owner/admin get nothing:
// their dashboard is already the whole-school queue.

export interface RoleQueueCard {
  title: string;
  detail: string;
  href: string;
  permission: string;
}

const QUEUES: Record<string, { heading: string; cards: RoleQueueCard[] }> = {
  hod_coordinator: {
    heading: "Results review queue",
    cards: [
      {
        title: "Report cards to review",
        detail: "Open a class, check its cards, and send the arm for approval.",
        href: "/report-cards",
        permission: "report-card.read",
      },
      {
        title: "Recording completeness",
        detail: "Where registers, scores and report cards are still missing.",
        href: "/reports",
        permission: "reports.completeness.read",
      },
      {
        title: "School timetable",
        detail: "The whole-school timetable, read-only.",
        href: "/timetable",
        permission: "timetable.read",
      },
    ],
  },
  exam_officer: {
    heading: "Exams and results queue",
    cards: [
      {
        title: "Report cards",
        detail: "Collate results class by class before approval and release.",
        href: "/report-cards",
        permission: "report-card.read",
      },
      {
        title: "Recording completeness",
        detail: "Where scores and report cards are still missing.",
        href: "/reports",
        permission: "reports.completeness.read",
      },
      {
        title: "Exam papers",
        detail: "Papers being prepared for the term's exams.",
        href: "/teacher/exam-papers",
        permission: "exam-paper.read",
      },
      {
        title: "Question bank",
        detail: "Questions waiting to be checked and approved.",
        href: "/teacher/question-bank",
        permission: "question.read",
      },
      {
        title: "Grading scheme",
        detail: "Components, weights and grade boundaries.",
        href: "/settings/grading",
        permission: "grading-scheme.read",
      },
    ],
  },
  guidance_counsellor: {
    heading: "Welfare queue",
    cards: [
      {
        title: "Cases waiting for a decision",
        detail: "Decide, or pass a case to the Principal, Head, a deputy or the class teacher.",
        href: "/behaviour",
        permission: "behaviour.read",
      },
      {
        title: "Parent messages",
        detail: "Conversations addressed or passed to you.",
        href: "/messages",
        permission: "messages.read",
      },
      {
        title: "Students",
        detail: "Find a student and open their behaviour record.",
        href: "/students",
        permission: "student.read",
      },
    ],
  },
  secretary: {
    heading: "Front-office queue",
    cards: [
      {
        title: "Admissions to review",
        detail: "New applications first, oldest first, so nothing waits long.",
        href: "/admissions",
        permission: "admission.read",
      },
      {
        title: "Parent messages",
        detail: "The school office inbox: reply, or pass a conversation on.",
        href: "/messages",
        permission: "messages.read",
      },
      {
        title: "Students",
        detail: "Student records and class placement, read-only.",
        href: "/students",
        permission: "student.read",
      },
      {
        title: "Events calendar",
        detail: "Term dates, holidays and school events.",
        href: "/events",
        permission: "calendar-event.read",
      },
    ],
  },
};

export function roleQueueFor(
  roleKeys: readonly string[],
  permissions: readonly string[],
  currentPath?: string,
): { heading: string; cards: RoleQueueCard[] } | null {
  if (roleKeys.includes("owner") || roleKeys.includes("admin")) return null;
  const duties = Object.keys(QUEUES).filter((k) => roleKeys.includes(k));
  if (duties.length === 0) return null;
  const seen = new Set<string>();
  const cards: RoleQueueCard[] = [];
  for (const duty of duties) {
    for (const card of QUEUES[duty]!.cards) {
      // The strip sits on the duty's home page, so its first card often
      // pointed at the page already on screen — a dead self-link for a
      // non-techy user. Never offer the current page as a destination.
      if (currentPath && card.href === currentPath) continue;
      if (seen.has(card.href)) continue;
      if (!hasPermission(permissions, card.permission)) continue;
      seen.add(card.href);
      cards.push(card);
    }
  }
  if (cards.length === 0) return null;
  return { heading: duties.length === 1 ? QUEUES[duties[0]!]!.heading : "Your queue", cards };
}
