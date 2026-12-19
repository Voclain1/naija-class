"use client";

import { zodResolver } from "@hookform/resolvers/zod";
import { Check, Copy, Loader2 } from "lucide-react";
import Link from "next/link";
import { useState } from "react";
import { useForm } from "react-hook-form";
import { z } from "zod";

import type { InviteAdminInput, InviteAdminResponse } from "@school-kit/types";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { ApiError } from "@/lib/api-client";
import { hasPermission } from "@/lib/auth/has-permission";
import { useAuth } from "@/lib/auth/use-auth";
import { nairaInputToKobo } from "@/lib/finance/naira-input";
import { inviteStaff } from "@/lib/staff/staff-api";

// /staff/invite — Slice 10 cp3, role dropdown added Phase 3 slice 15 cp2,
// teacher option added 2026-07-31 (closing the deferred.md "single teacher
// invite" gap).
//
// Originally cp3 shipped no role field: POST /users/invite hardcoded
// roleKey="admin" server-side, so this form could only create an
// administrator. Slice 15 added a real roleKey field to
// inviteAdminSchema/UsersService.invite for "admin" | "bursar". Teacher was
// excluded at the time on the assumption that TeacherProfile fields needed
// their own staging mechanism first — turned out not to be true: the accept
// flow never touches TeacherProfile for ANY role, so a directly-invited
// teacher lands exactly where a CSV-imported one does (teacher role granted,
// no profile yet) and picks up their staffNumber/specialty afterward via the
// existing "Create teacher profile" flow at /staff/[userId]/edit — no new
// plumbing required. CSV import remains available for bulk onboarding.
//
// Form-class protection (yesterday's class-arm lesson):
//   (a) Local `inviteFormSchema` matches FormValues exactly (all strings;
//       firstName/lastName allow "" so blank optionals don't trip
//       `.min(1).optional()` — the deferred.md empty-optional bug). No
//       `as never` cast needed because resolver output === FormValues.
//   (b) Root error block + per-field error rendered. No silent submit.

const inviteFormSchema = z.object({
  email: z
    .string()
    .trim()
    .min(1, "Email is required.")
    .email("Enter a valid email address."),
  firstName: z.string().trim().max(60, "First name is too long."),
  lastName: z.string().trim().max(60, "Last name is too long."),
  roleKey: z.enum(["admin", "bursar", "teacher", "health_officer", "librarian", "house_master", "storekeeper", "secretary"]),
  // Extra duty alongside the main role (#626). "" = none.
  // Must list every option rendered below and every
  // INVITE_APPOINTMENT_ROLE_KEYS entry (@school-kit/types) — parity is
  // asserted in page.spec.ts. HOD / Exam Officer / Guidance Counsellor
  // were rendered but missing here, so choosing them failed validation
  // silently (no field error was rendered either).
  appointment: z.enum(["", "principal", "head_teacher", "vice_principal", "assistant_head_teacher", "hod_coordinator", "exam_officer", "guidance_counsellor"]),
  // Monthly salary in naira, optional (2026-10-19). Turned into kobo with
  // string arithmetic (nairaInputToKobo); the field shows only to someone who
  // runs payroll.
  salary: z
    .string()
    .trim()
    .refine((v) => v === "" || nairaInputToKobo(v) !== null, "Enter an amount in naira, like 150000 or 150,000.50."),
});

type FormValues = z.infer<typeof inviteFormSchema>;

export default function InviteStaffPage() {
  const [created, setCreated] = useState<InviteAdminResponse | null>(null);
  const [copied, setCopied] = useState(false);

  const { permissions, roles, status } = useAuth();
  const canInviteAdmin = roles.some((role) => role.key === "owner");

  const form = useForm<FormValues>({
    resolver: zodResolver(inviteFormSchema),
    defaultValues: { email: "", firstName: "", lastName: "", roleKey: "teacher", appointment: "", salary: "" },
    mode: "onSubmit",
  });
  const canSetPay = hasPermission(permissions, "payroll.process");

  const roleKey = form.watch("roleKey");

  const onSubmit = form.handleSubmit(async (values) => {
    if (values.roleKey === "admin" && !canInviteAdmin) {
      form.setError("roleKey", { message: "Only a school owner can invite an administrator." });
      return;
    }
    try {
      // Strip blank optional names to undefined — the API schema accepts the
      // fields absent but rejects empty strings (.min(1)).
      const payload: InviteAdminInput = {
        email: values.email,
        firstName: values.firstName ? values.firstName : undefined,
        lastName: values.lastName ? values.lastName : undefined,
        roleKey: values.roleKey,
        ...(values.appointment ? { appointmentRoleKeys: [values.appointment] } : {}),
        ...(canSetPay && values.salary ? { monthlyGross: nairaInputToKobo(values.salary)! } : {}),
      };
      const res = await inviteStaff(payload);
      setCreated(res);
      setCopied(false);
      form.reset({ email: "", firstName: "", lastName: "", roleKey: "teacher", appointment: "", salary: "" });
    } catch (error) {
      if (error instanceof ApiError) {
        if (error.code === "EMAIL_TAKEN") {
          form.setError("email", {
            type: "manual",
            message: "A user with that email already exists in this school.",
          });
        } else if (error.code === "INVITATION_ALREADY_PENDING") {
          form.setError("email", {
            type: "manual",
            message: "An unexpired invitation already exists for that email.",
          });
        } else if (error.code === "SCHOOL_NOT_ACTIVE") {
          form.setError("root", {
            type: "manual",
            message: "Finish onboarding before inviting other staff.",
          });
        } else {
          form.setError("root", { type: "manual", message: error.message });
        }
      } else {
        form.setError("root", {
          type: "manual",
          message: "Could not reach the server. Try again in a moment.",
        });
      }
    }
  });

  const onCopy = async () => {
    if (!created) return;
    try {
      await navigator.clipboard.writeText(created.acceptUrl);
      setCopied(true);
    } catch {
      // Clipboard API unavailable (insecure context / permissions) — the URL
      // is still visible in the input for manual selection.
      setCopied(false);
    }
  };

  // Roles QA (2026-12-20): direct URL must not offer the invite form to
  // roles without user.invite (bursar, principal, secretary…); the API
  // already refuses, the page now says so plainly instead.
  if (status === "authed" && !hasPermission(permissions, "user.invite")) {
    return (
      <div className="mx-auto flex w-full max-w-xl flex-col gap-2">
        <h1 className="font-serif text-2xl font-medium tracking-tight text-foreground">Invite a staff member</h1>
        <p className="text-sm text-muted-foreground">
          Your role cannot invite staff. Ask the school owner or an administrator to send the invitation.
        </p>
      </div>
    );
  }

  if (created) {
    return (
      <div className="mx-auto flex w-full max-w-xl flex-col gap-6">
        <header className="flex flex-col gap-1">
          <h1 className="font-serif text-2xl font-medium tracking-tight text-foreground">
            Invitation created
          </h1>
          <p className="text-sm text-muted-foreground">
            {created.emailDelivery === "ACCEPTED" ? (
              <>
                We&apos;ve emailed the invitation to{" "}
                <strong>{created.invitation.email}</strong>. You can also copy
                the link below and send it yourself.
              </>
            ) : created.emailDelivery === "UNKNOWN" ? (
              <>
                We couldn&apos;t confirm the invitation email to{" "}
                <strong>{created.invitation.email}</strong> was delivered.
                Copy this link and send it yourself to be sure.
              </>
            ) : (
              <>
                The invitation email to{" "}
                <strong>{created.invitation.email}</strong> could not be sent.
                Copy this link and send it yourself.
              </>
            )}{" "}
            It expires in 7 days and can only be used once.
          </p>
        </header>

        <div className="flex flex-col gap-2 rounded-md border bg-muted/30 p-4">
          <Label htmlFor="accept-url">Accept link</Label>
          <div className="flex gap-2">
            <Input
              id="accept-url"
              readOnly
              value={created.acceptUrl}
              className="font-mono text-xs"
              onFocus={(e) => e.currentTarget.select()}
            />
            <Button type="button" variant="outline" onClick={onCopy}>
              {copied ? (
                <Check className="h-4 w-4" />
              ) : (
                <Copy className="h-4 w-4" />
              )}
              {copied ? "Copied" : "Copy"}
            </Button>
          </div>
          <p className="text-xs text-muted-foreground">
            We don&apos;t store this link — once you leave this page it
            can&apos;t be shown again. You can issue a new link from the
            staff list if this one is lost or expires.
          </p>
        </div>

        <div className="flex flex-wrap gap-2">
          <Button variant="outline" onClick={() => setCreated(null)}>
            Invite another
          </Button>
          <Button asChild>
            <Link href="/staff">View staff</Link>
          </Button>
        </div>
      </div>
    );
  }

  return (
    <div className="mx-auto flex w-full max-w-xl flex-col gap-6">
      <header className="flex flex-col gap-1">
        <h1 className="font-serif text-2xl font-medium tracking-tight text-foreground">
          Invite a staff member
        </h1>
        <p className="text-sm text-muted-foreground">
          They&apos;ll get a link to set their password and join your school
          as{" "}
          {roleKey === "bursar"
            ? "a bursar"
            : roleKey === "teacher"
              ? "a teacher"
              : roleKey === "health_officer"
                ? "the health officer, who keeps students' health records"
                : roleKey === "librarian"
                  ? "the librarian, who keeps the library's books and lends them"
                  : roleKey === "house_master"
                    ? "a house master, who keeps a hostel's boarders and visitor log (choose their hostel on its page after they join)"
                     : roleKey === "storekeeper"
                      ? "the storekeeper, who runs the school store and the asset register"
                      : roleKey === "secretary"
                        ? "the secretary / admin officer, who keeps front-office records and the parent inbox"
                      : "an administrator"}
          .
        </p>
      </header>

      {roleKey === "teacher" && (
        <div className="rounded-md border bg-muted/30 p-3 text-sm">
          <p className="font-medium">Onboarding several teachers at once?</p>
          <p className="mt-0.5 text-xs text-muted-foreground">
            The CSV import is faster for bulk onboarding.{" "}
            <Link
              href="/staff/import"
              className="text-foreground underline underline-offset-2"
            >
              Import teachers from CSV →
            </Link>{" "}
            Either way, staff number and specialty are added afterward from
            the staff member&apos;s profile page.
          </p>
        </div>
      )}

      <form onSubmit={onSubmit} className="flex flex-col gap-4" noValidate>
        {form.formState.errors.root && (
          <div className="rounded-md border border-destructive/40 bg-destructive/5 p-3 text-sm text-destructive">
            {form.formState.errors.root.message}
          </div>
        )}

        <div className="flex flex-col gap-1">
          <Label htmlFor="invite-email">Email</Label>
          <Input
            id="invite-email"
            type="email"
            autoFocus
            {...form.register("email")}
            aria-invalid={Boolean(form.formState.errors.email)}
          />
          {form.formState.errors.email && (
            <p className="text-sm text-destructive">
              {form.formState.errors.email.message}
            </p>
          )}
        </div>

        <div className="flex flex-col gap-1">
          <Label htmlFor="invite-role">Role</Label>
          <select
            id="invite-role"
            className="rounded-md border border-input bg-background px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-ring"
            {...form.register("roleKey")}
          >
            {canInviteAdmin && <option value="admin">Administrator</option>}
            <option value="bursar">Bursar</option>
            <option value="teacher">Teacher</option>
            <option value="health_officer">Health officer</option>
            <option value="librarian">Librarian</option>
            <option value="house_master">House master</option>
            <option value="storekeeper">Storekeeper</option>
            <option value="secretary">Secretary / Admin Officer</option>
          </select>
          <p className="text-xs text-muted-foreground">
            This is their main job in SchoolKit. A class teacher looks after one class (arm);
            a subject teacher teaches a subject to several classes. You choose which after they
            join, on their staff page — a teacher can be both.
          </p>
        </div>

        <div className="flex flex-col gap-1">
          <Label htmlFor="invite-appointment">Extra duty (optional)</Label>
          <select
            id="invite-appointment"
            className="rounded-md border border-input bg-background px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-ring"
            {...form.register("appointment")}
          >
            <option value="">None</option>
            <option value="head_teacher">Head Teacher (Headmistress/Headmaster)</option>
            <option value="principal">Principal</option>
            <option value="vice_principal">Vice Principal</option>
            <option value="assistant_head_teacher">Assistant Head Teacher</option>
            <option value="hod_coordinator">HOD / Level Coordinator</option>
            <option value="exam_officer">Exam Officer</option>
            <option value="guidance_counsellor">Guidance Counsellor</option>
          </select>
          {form.formState.errors.appointment && (
            <p className="text-sm text-destructive">
              {form.formState.errors.appointment.message}
            </p>
          )}
          <p className="text-xs text-muted-foreground">
            An extra duty on top of the main role above — for example, Teacher + Head Teacher.
            Principal, Head Teacher, Vice Principal and Assistant Head Teacher get whole-school
            oversight and leadership approvals (report approval/release, behaviour decisions,
            in-app announcements, admissions review); deputies get no Insights, mass email,
            website announcements or applicant documents.
            HOD / Level Coordinator, Exam Officer and Guidance Counsellor get only their
            duty&apos;s screens, not the whole-school dashboard. No extra duty gives payroll,
            staff-access changes or school settings.
          </p>
        </div>

        <div className="flex flex-col gap-3 sm:flex-row">
          <div className="flex flex-1 flex-col gap-1">
            <Label htmlFor="invite-firstName">First name (optional)</Label>
            <Input
              id="invite-firstName"
              {...form.register("firstName")}
              aria-invalid={Boolean(form.formState.errors.firstName)}
            />
            {form.formState.errors.firstName && (
              <p className="text-sm text-destructive">
                {form.formState.errors.firstName.message}
              </p>
            )}
          </div>
          <div className="flex flex-1 flex-col gap-1">
            <Label htmlFor="invite-lastName">Last name (optional)</Label>
            <Input
              id="invite-lastName"
              {...form.register("lastName")}
              aria-invalid={Boolean(form.formState.errors.lastName)}
            />
            {form.formState.errors.lastName && (
              <p className="text-sm text-destructive">
                {form.formState.errors.lastName.message}
              </p>
            )}
          </div>
        </div>

        {canSetPay && (
          <div className="flex flex-col gap-1">
            <Label htmlFor="invite-salary">Monthly salary in naira (optional)</Label>
            <Input
              id="invite-salary"
              inputMode="decimal"
              placeholder="e.g. 150,000"
              {...form.register("salary")}
              aria-invalid={Boolean(form.formState.errors.salary)}
              aria-describedby="invite-salary-help"
            />
            <p id="invite-salary-help" className="text-xs text-muted-foreground">
              Saved to their record when they accept, and filled in for you when you run payroll under
              Bursary → Payroll. You can change it later on their staff page.
            </p>
            {form.formState.errors.salary && (
              <p className="text-sm text-destructive">{form.formState.errors.salary.message}</p>
            )}
          </div>
        )}

        <div className="flex gap-2">
          <Button type="button" variant="outline" asChild>
            <Link href="/staff">Cancel</Link>
          </Button>
          <Button type="submit" disabled={form.formState.isSubmitting}>
            {form.formState.isSubmitting && (
              <Loader2 className="h-4 w-4 animate-spin" />
            )}
            {form.formState.isSubmitting ? "Sending…" : "Send invitation"}
          </Button>
        </div>
      </form>
    </div>
  );
}
