"use client";

import { Check, Loader2 } from "lucide-react";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { toast } from "sonner";

import {
  ONBOARDING_CLASS_GROUPS,
  type OnboardingClassGroupKey,
} from "@school-kit/types";

import {
  CalendarFormFields,
  calendarErrorPaths,
  hasCalendarErrors,
  initialCalendarState,
  toCalendarInput,
  validateCalendarState,
} from "@/components/academic-calendar/calendar-form-fields";
import { SchoolConsentText } from "@/components/legal/legal-links";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { ApiError } from "@/lib/api-client";
import { useAuth } from "@/lib/auth/use-auth";
import { apiErrorLines } from "@/lib/errors/api-error-lines";
import { track, trackOnboardingServerRejection } from "@/lib/observability/events";
import { completeOneScreenStart } from "@/lib/onboarding/onboarding-api";
import {
  DEFAULT_CLASS_GROUPS,
  oneScreenProblems,
  termSummaryLine,
  toggleClassGroup,
} from "@/lib/onboarding/one-screen-start";
import { cn } from "@/lib/utils";

// The one-screen start (2026-12-30). Everything a new school needs to be
// usable, on one screen, in plain words:
//
//   school name + phone (already filled in from signup)
//   Which classes do you run? (grouped chips)
//   term dates as one line, with Change for anyone whose dates differ
//   one button: Start adding students
//
// Logo, motto, address and invites are not here — Settings and the setup
// checklist own them, after first value. Consent is not re-asked: signup
// captured it. The checkbox below only appears for a school whose consent
// was never captured, so it is still captured exactly once.
//
// Mobile: single column, chips wrap, nothing wider than the card.
export function OneScreenStart() {
  const { school, user, setSchool } = useAuth();
  const router = useRouter();
  const [submitting, setSubmitting] = useState(false);
  const [problems, setProblems] = useState<string[]>([]);

  const [name, setName] = useState(school?.name ?? "");
  const [phone, setPhone] = useState(school?.phone ?? user?.phone ?? "");
  const [classGroups, setClassGroups] =
    useState<OnboardingClassGroupKey[]>(DEFAULT_CLASS_GROUPS);
  const [consented, setConsented] = useState(false);
  const needsConsent = school !== null && !school.ndprConsent;

  // Suggested dates, computed once so a re-render never shuffles them.
  const [initial] = useState(() => initialCalendarState());
  const [calendar, setCalendar] = useState(initial.state);
  const [changingDates, setChangingDates] = useState(false);
  const [showCalendarErrors, setShowCalendarErrors] = useState(false);
  const calendarErrors = validateCalendarState(calendar);

  async function onSubmit(e: React.FormEvent) {
    e.preventDefault();
    const found = oneScreenProblems({
      name,
      phone,
      classGroups,
      needsConsent,
      consented,
    });
    if (changingDates && hasCalendarErrors(calendarErrors)) {
      setShowCalendarErrors(true);
      found.push(...calendarErrors.all);
      if (school) {
        track("onboarding_step_rejected", {
          schoolId: school.id,
          step: 5,
          source: "client",
          issuePaths: calendarErrorPaths(calendarErrors),
          errorCode: "VALIDATION_ERROR",
        });
      }
    }
    setProblems(found);
    if (found.length > 0) return;

    setSubmitting(true);
    try {
      const res = await completeOneScreenStart({
        name: name.trim(),
        phone: phone.trim(),
        classGroups,
        // Only send dates the owner actually opened and checked; otherwise
        // the server's suggested calendar stands, as step 5 allowed.
        ...(changingDates ? { calendar: toCalendarInput(calendar) } : {}),
        ...(needsConsent ? { ndprConsent: true as const } : {}),
      });
      setSchool(res.school);
      track("onboarding_completed", { schoolId: res.school.id });
      // Straight to adding students — the first useful thing. The setup
      // call is a card on the dashboard checklist, never a gate here.
      router.replace("/students/intake");
    } catch (err) {
      if (err instanceof ApiError) trackOnboardingServerRejection(school?.id, 5, err);
      const lines = apiErrorLines(
        err instanceof ApiError ? err : null,
        "Could not reach the server. Try again in a moment.",
      );
      setProblems(lines);
      toast.error(lines[0]);
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <Card className="w-full min-w-0 max-w-xl">
      <CardHeader>
        <CardTitle>Your school is ready</CardTitle>
        <CardDescription>
          Check these few things, then start adding your students. You can
          change everything later in Settings.
        </CardDescription>
      </CardHeader>
      <CardContent>
        <form onSubmit={onSubmit} className="flex min-w-0 flex-col gap-5" noValidate>
          <div className="flex flex-col gap-2">
            <Label htmlFor="school-name">School name</Label>
            <Input
              id="school-name"
              value={name}
              onChange={(e) => setName(e.target.value)}
              autoComplete="organization"
            />
          </div>

          <div className="flex flex-col gap-2">
            <Label htmlFor="school-phone">Phone number</Label>
            <Input
              id="school-phone"
              type="tel"
              value={phone}
              onChange={(e) => setPhone(e.target.value)}
              autoComplete="tel"
            />
          </div>

          <fieldset className="min-w-0">
            <legend className="text-sm font-medium">Which classes do you run?</legend>
            <p className="mt-1 text-sm text-muted-foreground">
              Tap to change. Only these classes will show in your school.
            </p>
            <div className="mt-3 flex flex-wrap gap-2">
              {ONBOARDING_CLASS_GROUPS.map((group) => {
                const on = classGroups.includes(group.key);
                return (
                  <button
                    key={group.key}
                    type="button"
                    aria-pressed={on}
                    data-testid={`class-group-${group.key}`}
                    onClick={() => setClassGroups((prev) => toggleClassGroup(prev, group.key))}
                    className={cn(
                      "flex min-w-0 max-w-full items-center gap-2 rounded-full border px-4 py-2.5 text-left text-sm font-medium transition-colors",
                      on
                        ? "border-primary bg-primary text-primary-foreground"
                        : "border-input bg-background text-foreground hover:bg-muted",
                    )}
                  >
                    {on && <Check className="h-4 w-4 shrink-0" aria-hidden />}
                    <span className="min-w-0">
                      {group.label}
                      <span
                        className={cn(
                          "block truncate text-xs font-normal",
                          on ? "text-primary-foreground/80" : "text-muted-foreground",
                        )}
                      >
                        {group.detail}
                      </span>
                    </span>
                  </button>
                );
              })}
            </div>
          </fieldset>

          <div className="min-w-0 rounded-md border bg-muted/30 p-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <p className="min-w-0 text-sm">
                <span className="font-medium">Term dates: </span>
                <span className="text-muted-foreground">{termSummaryLine(calendar)}</span>
              </p>
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="shrink-0"
                aria-expanded={changingDates}
                onClick={() => setChangingDates((v) => !v)}
              >
                {changingDates ? "Done" : "Change"}
              </Button>
            </div>
            {changingDates && (
              <div className="mt-4 min-w-0">
                <CalendarFormFields
                  state={calendar}
                  onChange={setCalendar}
                  currentTermContainsToday={initial.currentTermContainsToday}
                  disabled={submitting}
                  errors={showCalendarErrors ? calendarErrors : undefined}
                />
              </div>
            )}
          </div>

          {needsConsent && (
            <label className="flex items-start gap-2 text-sm">
              <input
                type="checkbox"
                className="mt-1 shrink-0"
                checked={consented}
                onChange={(e) => setConsented(e.target.checked)}
              />
              <SchoolConsentText />
            </label>
          )}

          {problems.length > 0 && (
            <div
              role="alert"
              className="rounded-md border border-destructive/40 bg-destructive/5 px-4 py-3 text-sm text-destructive"
            >
              {problems.length === 1 ? (
                problems[0]
              ) : (
                <ul className="list-disc space-y-1 pl-5">
                  {problems.map((line) => (
                    <li key={line}>{line}</li>
                  ))}
                </ul>
              )}
            </div>
          )}

          <Button type="submit" disabled={submitting} className="w-full">
            {submitting && <Loader2 className="h-4 w-4 animate-spin" />}
            {submitting ? "Setting up…" : "Start adding students"}
          </Button>
          <p className="text-center text-xs text-muted-foreground">
            Logo, staff invites and other details can wait — they are in
            Settings when you are ready.
          </p>
        </form>
      </CardContent>
    </Card>
  );
}
