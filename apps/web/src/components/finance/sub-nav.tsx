"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { BadgeCheck, ChevronDown, FileText, LayoutDashboard, PiggyBank, Receipt, Tags, Users } from "lucide-react";

import { Button } from "@/components/ui/button";
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuGroup, DropdownMenuItem,
  DropdownMenuLabel, DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { hasPermission } from "@/lib/auth/has-permission";
import { useAuth } from "@/lib/auth/use-auth";
import { studentCreditReachable } from "@/lib/finance/student-credit";
import { getStudentCreditConfig } from "@/lib/finance/student-credit-api";
import { cn } from "@/lib/utils";

const destinations = [
  { href: "/finance/dashboard", label: "Overview", permission: "finance.dashboard.read", icon: LayoutDashboard },
  { href: "/finance/fees", label: "Fees", permission: "fee-category.read", icon: Tags },
  { href: "/finance/invoices", label: "Invoices", permission: "invoice.read", icon: FileText },
  { href: "/finance/debtors", label: "Debtors", permission: "finance.debtors.read", icon: Users },
  { href: "/finance/bank-transfers", label: "Payment verification", permission: "payment.read", icon: BadgeCheck },
] as const;

const groups = [
  { label: "Collections", items: [{ href: "/finance/reminders", label: "Payment reminders", permissions: ["finance.debtors.read", "finance.debtors.remind"] }] },
  { label: "Billing", items: [
    { href: "/finance/charges", label: "Extra charges", permissions: ["charge.read"] },
    { href: "/finance/discounts", label: "Discounts", permissions: ["discount-rule.read"] },
  ] },
  { label: "Expenditure", items: [
    { href: "/finance/expenses", label: "Expenses", permissions: ["expense.read"] },
    { href: "/finance/payroll", label: "Payroll", permissions: ["payroll.read"] },
  ] },
  { label: "Configuration", items: [{ href: "/settings/finance/payments", label: "Payment settings", permissions: ["school.read"] }] },
] as const;

const pill = "inline-flex min-h-10 items-center justify-center gap-1.5 whitespace-normal rounded-full border px-3 py-1.5 text-center text-xs font-semibold transition-colors motion-reduce:transition-none sm:text-sm";

export function FinanceSubNav() {
  const pathname = usePathname() ?? "";
  const { permissions, roles, school, user } = useAuth();
  const financeRole = roles.some((role) => ["owner", "admin", "bursar"].includes(role.key));
  // Student credit is hidden while the switch is off and the school holds
  // no credit entries; existing credit keeps the section reachable so it
  // can be read, reversed or refunded (docs/modules/student-credit.md §6).
  const [creditReachable, setCreditReachable] = useState(false);
  const canReadPayments = hasPermission(permissions, "payment.read");
  useEffect(() => {
    if (!canReadPayments) {
      setCreditReachable(false);
      return;
    }
    let cancelled = false;
    void getStudentCreditConfig()
      .then((config) => { if (!cancelled) setCreditReachable(studentCreditReachable(config)); })
      .catch(() => { if (!cancelled) setCreditReachable(false); });
    return () => { cancelled = true; };
  }, [canReadPayments, school?.id, user?.id, pathname]);
  const active = (href: string) => pathname === href || pathname.startsWith(href + "/");
  const visibleGroups = groups.map((group) => ({
    ...group,
    items: group.items.filter((item) => item.permissions.every((permission) => hasPermission(permissions, permission))),
  })).filter((group) => group.items.length > 0);

  return (
    <div className="flex min-w-0 flex-wrap items-start justify-between gap-2">
      <nav aria-label="Finance sections" className="flex min-w-0 flex-wrap items-center gap-1.5">
        {destinations.filter((item) => hasPermission(permissions, item.permission) &&
          (item.permission !== "payment.read" || financeRole)).map(({ href, label, icon: Icon }) => (
          <Link key={href} href={href} aria-current={active(href) ? "page" : undefined}
            className={cn(pill, "sk-section-tab focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
              active(href) ? "border-primary/20 bg-primary/10 text-primary" : "border-border bg-card text-muted-foreground hover:bg-accent hover:text-foreground")}>
            <Icon className="size-3.5 shrink-0" aria-hidden /> {label}
          </Link>
        ))}
        {creditReachable && (
          <Link href="/finance/student-credit" aria-current={active("/finance/student-credit") ? "page" : undefined}
            className={cn(pill, "sk-section-tab focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
              active("/finance/student-credit") ? "border-primary/20 bg-primary/10 text-primary" : "border-border bg-card text-muted-foreground hover:bg-accent hover:text-foreground")}>
            <PiggyBank className="size-3.5 shrink-0" aria-hidden /> Student credit
          </Link>
        )}
        {visibleGroups.length > 0 && <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button type="button" variant="outline" className={cn(pill, "h-auto whitespace-normal")}>
              More finance <ChevronDown className="size-3.5 shrink-0" aria-hidden />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start" className="min-w-48">
            {visibleGroups.map((group) => (
              <DropdownMenuGroup key={group.label}>
                <DropdownMenuLabel className="text-xs text-muted-foreground">{group.label}</DropdownMenuLabel>
                {group.items.map((item) => (
                  <DropdownMenuItem key={item.href} asChild>
                    <Link href={item.href} aria-current={active(item.href) ? "page" : undefined}>{item.label}</Link>
                  </DropdownMenuItem>
                ))}
              </DropdownMenuGroup>
            ))}
          </DropdownMenuContent>
        </DropdownMenu>}
      </nav>
      {hasPermission(permissions, "payment.record") && <Button asChild size="sm" className="h-auto min-h-10 max-w-full whitespace-normal text-center">
        <Link href="/finance/payments/record"><Receipt className="mr-1.5 size-4" aria-hidden />Record payment</Link>
      </Button>}
    </div>
  );
}
