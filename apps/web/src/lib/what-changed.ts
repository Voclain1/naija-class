// "What's new" — the signed-in product-updates page (docs/modules/what-changed.md).
//
// CONTENT RULES (owner's direction, 2026-12-18/19):
//   * Plain language a non-technical member of staff understands first time.
//   * Only obvious, important fixes and features a school would notice.
//     Internal work (CI, migrations, rate-limit internals, test fixtures,
//     security inference details) never appears here.
//   * Nothing dated before 18 December 2026.
//   * Every entry needs the owner's review and approval before it is
//     published. Adding an entry to this file in a draft PR is the review
//     step; merging that PR is what publishes it. Do not add an entry for
//     work that is not merged and live yet.
//
// The page is for signed-in staff only and is kept out of search engines
// three ways: the root layout's noindex metadata (repeated on the page
// itself below), the X-Robots-Tag header middleware.ts sets for this path,
// and robots.ts disallowing everything except the public entry pages. It is
// in no sitemap: the staff app has none, and the portal sitemaps list only
// a school's public pages.

export const WHAT_CHANGED_PATH = "/what-changed";

export const WHAT_CHANGED_METADATA = {
  title: "What's new — SchoolKit",
  description: "New features and important fixes in SchoolKit, in plain words.",
  robots: { index: false, follow: false },
} as const;

export interface WhatChangedItem {
  /** Short plain-language headline. Omitted for one-line fixes. */
  title?: string;
  body: string;
}

export interface WhatChangedSection {
  heading: "New" | "Improved" | "Fixed";
  items: WhatChangedItem[];
}

export interface WhatChangedRelease {
  /** ISO date (YYYY-MM-DD) the changes reached schools. */
  date: string;
  /** The same date in words, as shown on the page. */
  dateLabel: string;
  sections: WhatChangedSection[];
}

/** Newest first. The page starts at 18 December 2026 — nothing earlier. */
export const WHAT_CHANGED_RELEASES: WhatChangedRelease[] = [
  {
    date: "2026-12-31",
    dateLabel: "31 December 2026",
    sections: [
      { heading: "New", items: [
        { title: "Branches — two schools, one administrator", body: "If you run a nursery/primary school and a college, or schools in two places, you can now add the second school under the same administrator and switch between them from the sidebar. Each school keeps its own students, classes, fees, staff and results — nothing mixes. Free for Pioneer schools for now; after Pioneer, available on paid plans." },
        { title: "Start in one screen", body: "New schools now start on one simple screen: pick the classes you run, confirm your term dates, and start adding students. No long wizard, and no setup call standing in your way." },
        { title: "Students go straight into their class", body: "When you add or import students and name their class, they are placed in that class for the current term automatically. Arms are never required." },
      ]},
    ],
  },
  {
    date: "2026-12-30",
    dateLabel: "30 December 2026",
    sections: [
      { heading: "New", items: [
        { title: "Parents can pay by direct bank transfer", body: "Save your school bank details and show them to parents, and parents will see Bank transfer in their portal — even if you do not use Paystack. Parents transfer, upload their receipt, and you confirm it." },
        { title: "Staff bank account for salary", body: "Owners and administrators can now save each staff member's bank name, account number and account name beside their salary, so payroll shows where each salary should go. Account numbers stay hidden except the last four digits." },
        { title: "Real demo video", body: "Watch a real school being set up on SchoolKit, step by step, at schoolkit.ng/demo." },
      ]},
      { heading: "Improved", items: [
        { title: "Everyday things first", body: "The menu now puts Dashboard, Fees & payments, Students, Academics, Staff and Communication at the top, with the rest below — nothing was removed. The dashboard buttons now show only day-to-day work: Attendance, Payments, Students, Parents and Messages first." },
      ]},
      { heading: "Fixed", items: [
        { title: "No more silent ₦0 invoices", body: "If fees have not been set, SchoolKit now stops and tells you plainly instead of creating ₦0 invoices. A genuinely free term still works after you confirm it on purpose." },
      ]},
    ],
  },
  {
    date: "2026-12-29",
    dateLabel: "28–29 December 2026",
    sections: [
      { heading: "New", items: [
        { title: "Install SchoolKit on your phone", body: "Staff can now install SchoolKit like an app from the browser, with an Install app button always at the top." },
        { title: "Branded exports", body: "PDF and Excel exports now carry your school name and logo with SchoolKit branding. CSV stays plain for your records." },
        { title: "Import students from the files you already have", body: "Student lists can now come from Excel, Word, PDF, CSV and more, including several files at once. Blank dates of birth are fine — add them later." },
      ]},
      { heading: "Improved", items: [
        { title: "Student sign-in, tidied", body: "Clearer student login page, and signing out returns students to the right login with their school code already filled in." },
      ]},
    ],
  },
  {
    date: "2026-12-23",
    dateLabel: "23 December 2026",
    sections: [
      { heading: "New", items: [
        { title: "Student wallet", body: "An owner or admin can now turn on a wallet for each student in payment settings. When it is on, money paid above an invoice is held in that student's wallet for a later invoice, instead of sitting unapplied. It is off until your school chooses it." },
      ]},
      { heading: "Improved", items: [
        { title: "Choose how parents are presented payment choices", body: "Payment settings now let an owner or admin choose invoice first, wallet first, or parent chooses, and decide whether wallet money is applied automatically when a new invoice is issued." },
      ]},
      { heading: "Fixed", items: [
        { body: "The student wallet page is now easy to find in Finance even before it is turned on, with a clear link to the setting instead of a hidden page." },
      ]},
    ],
  },
  {
    date: "2026-12-21",
    dateLabel: "21 December 2026",
    sections: [
      { heading: "New", items: [
        { title: "Student sign-in on the school website", body: "Students can now sign in with their school code, admission number and password to see their profile and attendance." },
        { title: "Welcome email for new schools", body: "When a school registers, we now send a short welcome email with the setup steps in order." },
        { title: "Helpful guides on our website", body: "New plain-language guides on attendance, timetables, school websites, data protection and second-term resumption." },
      ]},
      { heading: "Improved", items: [
        { title: "A fresher parent home", body: "Parents now see their family balance, quick actions and each child clearly, with a modern menu on phones." },
        { title: "Teacher quick buttons", body: "Teachers now have one-tap buttons for attendance, gradebook, homework, lesson notes, timetable and messages." },
      ]},
      { heading: "Fixed", items: [
        { body: "The Students sign-in link on school websites now works instead of being a dead card." },
        { body: "Outdated wording saying students could not sign in has been removed." },
      ]},
    ],
  },
  {
    date: "2026-12-20",
    dateLabel: "20 December 2026",
    sections: [
      { heading: "New", items: [
        { title: "What's new page", body: "This page lists new features and important fixes in plain words, so every member of staff can see what has changed." },
      ]},
      { heading: "Improved", items: [
        { title: "Only the pages for your role", body: "Menus now show the pages each role works on, and opening a page your role does not use by direct link is blocked with a plain explanation." },
        { title: "Easier on phones", body: "Larger fields and buttons across parent, staff and student pages, with less sideways scrolling and no zoom surprises when typing." },
        { title: "Safer discount defaults", body: "New discounts now start as a percentage for one term, instead of a full lifetime waiver." },
      ]},
      { heading: "Fixed", items: [
        { body: "Payslips can now be created and viewed after payroll is approved, without transferring salary." },
        { body: "Scores for a future term are now refused instead of being saved in the wrong place." },
        { body: "Expense dates now use the Nigerian school day, and a category must be chosen before saving." },
      ]},
    ],
  },
  {
    date: "2026-12-19",
    dateLabel: "19 December 2026",
    sections: [
      { heading: "New", items: [
        { title: "Finance visibility controls", body: "Fee figures are shown only to the owner, administrators and bursar by default. An administrator can choose to show a principal or head teacher a summary, read-only figures, selected options, or full access." },
        { title: "Staff attendance", body: "Staff can clock in and out, and school leaders can see who is in for the day." },
        { title: "Parent password help", body: "Staff can send a parent a secure password-reset email. The link goes only to the parent and expires after one hour." },
      ]},
      { heading: "Improved", items: [
        { title: "Parent portal", body: "Parents can now see attendance, a home summary with balance, messages and homework, clearer navigation, and switch between their children more easily." },
        { title: "Admission application form", body: "Mistakes are shown beside each field, answers are kept if the page refreshes in the same tab, and long class lists can be searched." },
        { title: "Specialist staff work", body: "Each specialist role opens on its own work queue, and counsellors can pass a case to the right leader with a reason." },
        { title: "Teacher pages", body: "Homework and lesson-plan pages now explain when no subject has been assigned yet and who to ask." },
      ]},
      { heading: "Fixed", items: [
        { body: "Bursars now open on the finance dashboard instead of a dashboard error." },
        { body: "Staff totals now include pending invitations, matching the staff list below them." },
        { body: "Teacher attendance now opens on the Nigerian school day." },
        { body: "Parents who already have portal access are no longer offered another portal invitation." },
      ]},
    ],
  },
  {
    date: "2026-12-18",
    dateLabel: "18 December 2026",
    sections: [
      {
        heading: "New",
        items: [
          {
            title: "More staff roles that match real schools",
            body: "Vice Principal, Assistant Head Teacher, HOD/Level Coordinator, Exam Officer, Guidance Counsellor, Secretary. Each role sees only what they need, with their own dashboard. Head Teacher/Principal can be invited directly.",
          },
          {
            title: "Guided school setup",
            body: "Ordered checklist, choose CRS or IRS and languages, add/remove subjects in bulk.",
          },
          {
            title: "Student health records",
            body: "Secure health tab, captured at admission. Only owner, admin and health officer can see them.",
          },
          {
            title: "Fee receipts and discounts",
            body: "View/print/share receipts, band pricing, sibling discounts, clearer invoice references and due dates.",
          },
        ],
      },
      {
        heading: "Improved",
        items: [
          {
            title: "Staff invitations now arrive by email",
            body: "With copy-link fallback.",
          },
          {
            title: "Term rollover guidance",
            body: "Clear next steps when a term ends, nothing moves automatically, dashboard figures stay in the selected term.",
          },
          {
            title: "Report cards",
            body: "Correct level, same grades as gradebook, accurate status.",
          },
          {
            title: "Registration and sign-in",
            body: "Clearer required fields, show/hide password, helpful duplicate-email guidance.",
          },
          {
            title: "Dates and records",
            body: "Nigerian date format, student class and status shown clearly.",
          },
          {
            title: "Faster for big schools",
            body: "Fairer limits for schools on one network, faster dashboard, fee reminders sent reliably in background.",
          },
        ],
      },
      {
        heading: "Fixed",
        items: [
          { body: "Duplicate students now warn before creating a second record." },
          { body: "Safeguarding messages no longer hidden from the only overseer." },
        ],
      },
    ],
  },
];
