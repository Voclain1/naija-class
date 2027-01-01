import Link from "@/components/portal-link";

import { PortalNav } from "@/components/portal-nav";
import { SchoolBanner } from "@/components/school-banner";
import { SignOutButton } from "@/components/sign-out-button";

// Parent-facing "What's new": only changes families would notice, in plain
// words. Staff entries live on the staff page (docs/modules/what-changed.md).
const ENTRIES = [
  {
    dateLabel: "30 December 2026",
    items: [
      ["Pay by direct bank transfer", "If your school shows its bank details, you will see Bank transfer as a payment option here — transfer to the school's account, upload your receipt, and the school confirms it."],
    ],
  },
  {
    dateLabel: "28–29 December 2026",
    items: [
      ["Student sign-in, tidied", "The student login page is clearer, and signing out returns students to the right login with their school code already filled in."],
    ],
  },
  {
    dateLabel: "23 December 2026",
    items: [
      ["Student wallet", "If your school turns on student wallets, money paid above an invoice can be held in your child's wallet for a later invoice. You will see the wallet balance and history on your child's page. Nothing changes unless your school turns it on."],
    ],
  },
  {
    dateLabel: "21 December 2026",
    items: [
      ["A fresher parent home", "Your family balance, quick actions and each child are now clearer, with a modern menu on phones."],
      ["Student sign-in on the school website", "Students can sign in with their school code, admission number and password to see their profile and attendance."],
    ],
  },
  {
    dateLabel: "20 December 2026",
    items: [
      ["Easier on phones", "Larger fields and buttons, with less sideways scrolling when you sign in or pay in instalments."],
    ],
  },
  {
    dateLabel: "19 December 2026",
    items: [
      ["More on your parent home", "Attendance, balance summary, messages and homework, with easier switching between your children."],
      ["Password help from the school", "The school office can now send you a secure password-reset email that expires after one hour."],
    ],
  },
] as const;

export default function WhatsNewPage() {
  return (
    <main className="mx-auto flex min-h-screen w-full max-w-2xl flex-col gap-5 px-4 pb-32 pt-6 sm:pb-12 sm:pt-10">
      <SchoolBanner />
      <PortalNav />
      <header className="flex items-center justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold tracking-tight">What&apos;s new</h1>
          <p className="text-sm text-muted-foreground">New features and important fixes for parents, in plain words.</p>
        </div>
        <SignOutButton />
      </header>
      {ENTRIES.map((entry) => (
        <section key={entry.dateLabel} aria-label={entry.dateLabel} className="rounded-[1.75rem] border bg-card p-4 shadow-sm sm:p-5">
          <h2 className="text-base font-semibold">{entry.dateLabel}</h2>
          <ul className="mt-3 space-y-3">
            {entry.items.map(([title, body]) => (
              <li key={title} className="text-sm leading-6">
                <strong className="font-semibold">{title}</strong> — {body}
              </li>
            ))}
          </ul>
        </section>
      ))}
      <Link href="/" className="flex min-h-11 items-center justify-center rounded-full border bg-card px-4 py-2 text-sm font-semibold shadow-sm transition hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
        ← Back to your children
      </Link>
    </main>
  );
}
