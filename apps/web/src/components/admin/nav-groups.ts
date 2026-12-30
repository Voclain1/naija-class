import type { NavItem } from "./nav-items";

// Menu families (2026-10-19, the owner's request: "too many menu items …
// group them according to relevance, like a family … easier for a
// non-technical user to navigate without getting stuck or lost").
//
// A family is what a member of staff would call the work, not how the code is
// organised: the students, the staff, the academics, the school's facilities. Each item names its family in nav-items.ts (`group`); NavList
// (nav-list.tsx) folds them into sections that open and close.
//
// Rules the menu keeps, so a short menu never turns into a maze:
//   * A person who can see few pages (a librarian, a bursar) gets a plain list,
//     no sections: FLAT_MENU_MAX below.
//   * A family with one visible page is not a section: the page shows on its
//     own, with nothing to open.
//   * The section holding the page you are on is always open.
export const NAV_GROUP_LABELS = {
  // Names approved by the owner on 2026-10-19 (docs/modules/id-cards-and-store.md
  // §1): students and staff apart, and the words a Nigerian school office uses.
  students: "Students",
  staff: "Staff",
  academics: "Academics",
  results: "Examinations & results",
  welfare: "Student welfare",
  facilities: "Facilities",
  communication: "Communication",
  reports: "Reports",
  setup: "School setup",
  // Teacher portal families.
  "my-classes": "My classes",
  lessons: "Lesson notes",
  school: "School",
} as const;

export type NavGroupKey = keyof typeof NAV_GROUP_LABELS;

/** At or below this many pages, the menu is a plain list with no sections. */
export const FLAT_MENU_MAX = 8;

export type NavBlock =
  | { kind: "item"; item: NavItem }
  | { kind: "group"; key: NavGroupKey; label: string; items: NavItem[] };

/**
 * The menu's shape for one person: items grouped by family, in the order each
 * family first appears. An item with no family keeps its place.
 */
// Daily-importance order (2026-12-24, owner: important school activities
// must be fastest to locate). Families first, then pages inside each family;
// standalone Dashboard and Fees & payments lead, My profile and What's new
// close. Permission filtering happens before this, so ordering can never
// reveal a page a role cannot open.
// Owner, 2026-12-30: do not remove menu items — the crucial ones stay at
// the top, the optional ones below them. Crucial = the work a school does
// every day (students, attendance/academics, staff, talking to parents);
// optional/seasonal = results machinery, welfare, facilities, reports and
// setup, in that order. Every page stays reachable in the menu and search.
const GROUP_ORDER: NavGroupKey[] = [
  "students", "academics", "staff", "communication",
  // Teacher families sit with the daily work, before Examinations &
  // results: a teacher's own classes come before exam machinery. Admin
  // items never use these keys, so the admin order is unchanged.
  "my-classes", "lessons",
  "results", "welfare", "facilities", "reports", "setup", "school",
];
const ITEM_PRIORITY: Record<string, number> = {
  "/dashboard": 0, "/finance/dashboard": 1,
  // Teacher shell: Dashboard leads, Profile closes. Without these both
  // fell to the 500 default and sorted after every family.
  "/teacher/dashboard": 0, "/teacher/profile": 902,
  // Inside Students, daily pages first: the roster, who is in which class,
  // and parents — then intake (admissions/import) and ID cards.
  "/students": 10, "/enrollments": 11, "/guardians": 12, "/admissions": 13, "/students/import": 14, "/enrollments/promote": 15, "/id-cards/students": 16,
  "/teacher/attendance": 20, "/smart-attendance": 21, "/gate": 22, "/timetable": 23,
  "/homework": 24, "/teacher/lesson-plans": 25, "/teacher/curriculum": 26, "/teacher/question-bank": 27,
  "/staff": 30, "/staff-attendance": 31, "/hr": 32, "/id-cards/staff": 33,
  "/messages": 40, "/announcements": 41, "/news": 42, "/events": 43, "/settings/website": 44,
  "/gradebook": 50, "/report-cards": 51, "/teacher/exam-papers": 52, "/teacher/cbt": 53, "/report-cards/pins": 54,
  "/behaviour": 60, "/health": 61, "/sickbay": 62,
  "/store": 70, "/transport": 71, "/hostels": 72, "/boarding": 73, "/library": 74,
  "/reports": 80, "/insights": 81,
  "/settings/academic": 90, "/settings/grading": 91, "/settings": 92, "/settings/modules": 93,
  "/settings/profile": 900, "/what-changed": 901,
};
const priority = (item: NavItem) => ITEM_PRIORITY[item.href] ?? 500;

export function buildNavBlocks(items: NavItem[]): NavBlock[] {
  if (items.length <= FLAT_MENU_MAX)
    return [...items].sort((a, b) => priority(a) - priority(b)).map((item) => ({ kind: "item", item }));
  const blocks: NavBlock[] = [];
  const byKey = new Map<NavGroupKey, Extract<NavBlock, { kind: "group" }>>();
  for (const item of items) {
    if (!item.group) {
      blocks.push({ kind: "item", item });
      continue;
    }
    let block = byKey.get(item.group);
    if (!block) {
      block = { kind: "group", key: item.group, label: NAV_GROUP_LABELS[item.group], items: [] };
      byKey.set(item.group, block);
      blocks.push(block);
    }
    block.items.push(item);
  }
  for (const b of blocks) if (b.kind === "group") b.items.sort((a, c) => priority(a) - priority(c));
  const blockRank = (b: NavBlock) =>
    b.kind === "group" ? 100 + GROUP_ORDER.indexOf(b.key) * 10 : priority(b.item) < 100 ? priority(b.item) : 1000 + priority(b.item);
  blocks.sort((a, b) => blockRank(a) - blockRank(b));
  // A family of one is just a page.
  return blocks.map((b) => (b.kind === "group" && b.items.length === 1 ? { kind: "item", item: b.items[0]! } : b));
}

/**
 * The item for the page you are on: the longest href that the path starts
 * with, so /report-cards/pins lights Result Checker and not Report Cards too,
 * and /teacher/attendance/subject lights Subject attendance alone.
 */
export function activeHref(items: NavItem[], pathname: string): string | null {
  let best: string | null = null;
  for (const item of items) {
    if (!item.enabled) continue;
    if (pathname === item.href || pathname.startsWith(`${item.href}/`)) {
      if (!best || item.href.length > best.length) best = item.href;
    }
  }
  return best;
}

/** Plain words someone might type to find a page ("fees", "parents"). */
export function matchesNavSearch(item: NavItem, query: string): boolean {
  const q = query.trim().toLowerCase();
  if (!q) return true;
  const group = item.group ? NAV_GROUP_LABELS[item.group] : "";
  return [item.label, group, ...(item.keywords ?? [])].some((w) => w.toLowerCase().includes(q));
}
