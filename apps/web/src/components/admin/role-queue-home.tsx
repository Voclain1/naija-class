"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";

import { roleQueueFor } from "@/lib/auth/role-queue";
import { useAuth } from "@/lib/auth/use-auth";

/**
 * The delegated-duty queue strip at the top of a role's home page
 * (HOD/Exam → /reports, Counsellor → /behaviour, Secretary →
 * /admissions). Renders nothing for everyone else. Cards are plain
 * links to the queues that already exist — no new data fetch, so the
 * home page is never slower or more fragile for it.
 */
export function RoleQueueHome() {
  const { roles, permissions } = useAuth();
  const pathname = usePathname() ?? undefined;
  const queue = roleQueueFor(
    roles.map((r) => r.key),
    permissions,
    pathname,
  );
  if (!queue) return null;
  return (
    <section aria-label={queue.heading} className="flex flex-col gap-3">
      <h2 className="text-lg font-medium">{queue.heading}</h2>
      <ul className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
        {queue.cards.map((card) => (
          <li key={card.href}>
            <Link
              href={card.href}
              className="block h-full rounded-lg border bg-card p-4 transition-colors hover:bg-muted/40"
            >
              <span className="block text-sm font-medium text-foreground">{card.title}</span>
              <span className="mt-1 block text-sm text-muted-foreground">{card.detail}</span>
            </Link>
          </li>
        ))}
      </ul>
    </section>
  );
}
