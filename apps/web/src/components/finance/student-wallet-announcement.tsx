"use client";

// One-time announcement banner for the student wallet, shown in the admin
// shell so owner/admin (dashboard home) and bursar (finance dashboard
// home) both see it once. Dismissal is stored per school + user in this
// browser; the banner never blocks work and links to What's new plus the
// right next step for the viewer's role.

import Link from "next/link";
import { PiggyBank, X } from "lucide-react";
import { useEffect, useState } from "react";

import { useAuth } from "@/lib/auth/use-auth";
import {
  canSeeStudentWalletAnnouncement,
  studentWalletAnnouncementKey,
} from "@/lib/finance/student-wallet-announcement";

export function StudentWalletAnnouncement() {
  const { roles, school, user } = useAuth();
  const roleKeys = roles.map((role) => role.key);
  const eligible = canSeeStudentWalletAnnouncement(roleKeys);
  const canConfigure = roleKeys.some((key) => key === "owner" || key === "admin");
  const [visible, setVisible] = useState(false);

  useEffect(() => {
    if (!eligible || !school?.id || !user?.id) {
      setVisible(false);
      return;
    }
    try {
      setVisible(
        window.localStorage.getItem(
          studentWalletAnnouncementKey(school.id, user.id),
        ) === null,
      );
    } catch {
      // Private browsing: still show it; dismissal works for this view.
      setVisible(true);
    }
  }, [eligible, school?.id, user?.id]);

  if (!visible) return null;

  function dismiss() {
    if (school?.id && user?.id) {
      try {
        window.localStorage.setItem(
          studentWalletAnnouncementKey(school.id, user.id),
          "dismissed",
        );
      } catch {
        // Nothing to persist; hiding for this view is still correct.
      }
    }
    setVisible(false);
  }

  return (
    <section
      aria-label="New: student wallet"
      className="mb-4 flex min-w-0 flex-wrap items-start gap-3 rounded-xl border border-emerald-300 bg-emerald-50 p-4 text-sm text-emerald-950 dark:border-emerald-800 dark:bg-emerald-950 dark:text-emerald-50"
    >
      <PiggyBank className="mt-0.5 size-5 shrink-0" aria-hidden />
      <div className="min-w-0 flex-1">
        <p className="font-semibold">New: student wallet</p>
        <p className="mt-1 max-w-3xl leading-6">
          Your school can now hold overpayments in a wallet for each student
          and apply the money to a later invoice. It is off until an owner
          or admin turns it on — nothing changes for parents until then.
        </p>
        <p className="mt-2 flex flex-wrap gap-x-4 gap-y-1 font-medium">
          <Link href="/what-changed" className="underline underline-offset-2">
            Read what&apos;s new
          </Link>
          {canConfigure ? (
            <Link
              href="/settings/finance/payments"
              className="underline underline-offset-2"
            >
              Open payment settings
            </Link>
          ) : (
            <Link
              href="/finance/student-credit"
              className="underline underline-offset-2"
            >
              View student wallets
            </Link>
          )}
        </p>
      </div>
      <button
        type="button"
        onClick={dismiss}
        aria-label="Dismiss student wallet announcement"
        className="inline-flex min-h-11 min-w-11 shrink-0 items-center justify-center rounded-full hover:bg-emerald-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring dark:hover:bg-emerald-900"
      >
        <X className="size-5" aria-hidden />
      </button>
    </section>
  );
}
