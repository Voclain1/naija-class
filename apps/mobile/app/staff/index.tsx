import { useMemo } from "react";
import { Linking, ScrollView, StyleSheet, View } from "react-native";
import { Redirect, useRouter } from "expo-router";
import { useQuery } from "@tanstack/react-query";
import { formatKobo, formatMinuteOfDay, type DashboardAlertType } from "@school-kit/types";

import { LoadError } from "../../src/components/load-error";
import { staffTeacherScope } from "../../src/lib/api/staff-attendance";
import { staffMyTimetable } from "../../src/lib/api/staff-schedule";
import { staffAdminDashboard } from "../../src/lib/api/staff-admin";
import { staffFinanceDashboard } from "../../src/lib/api/staff-finance";
import { dedupeByRoute, moneyBand, quickActions, showsMoneyBand } from "../../src/lib/staff/bursar";
import { queryKeys } from "../../src/lib/query/keys";
import { useSession } from "../../src/lib/auth/session";
import { SchoolBadge } from "../../src/components/school-badge";
import { hasPermission } from "../../src/lib/auth/permissions";
import {
  canReadCompleteness,
  isReportCardApprover,
  isSchoolAdmin,
  isTeacher,
} from "../../src/lib/auth/roles";
import { serverToday } from "../../src/lib/staff/server-date";
import { formatLongDate as formatToday, greeting, isoWeekdayOf } from "../../src/lib/when";
import { useTermContext } from "../../src/lib/staff/use-term-context";
import { WEB_NOT_CONFIGURED_MESSAGE, signedInWebUrl, webUrl } from "../../src/lib/web-handoff";
import { alertInAppRoute } from "../../src/lib/staff/messages";
import { staffWebHandoff } from "../../src/lib/api/staff-auth";
import { staffDestinations, type Destination } from "../../src/lib/navigation/destinations";
import { getSmartAttendanceAccess, hasSmartAttendanceAccess } from "../../src/lib/smart-attendance/api";
import { AppMenu, MenuButton, useAppMenu } from "../../src/components/app-menu";
import { spacing } from "../../src/theme/tokens";
import { Body, Card, Notice, Screen } from "../../src/components/ui";
import { PushStatusNotice } from "../../src/components/push-status-notice";
import { LogoReminderCard, SetupProgressCard } from "../../src/components/owner-notices";
import {
  ActionTile,
  EmptyState,
  ScreenHeader,
  SectionHeader,
  Skeleton,
  StatRow,
  TileGrid,
  type IconName,
} from "../../src/components/layout";

// The staff dashboard — one screen, shaped by WHO is signed in.
//
// CP8 built it for teachers only, and CP4 found the cost: every staff user was
// sent to `/teacher-scope/me`, which the server refuses without the teacher
// role, so a pure owner or admin saw "We couldn't load your classes" on the
// very first screen. Now each band renders only for the people it works for:
//
//   TEACHER band — next lesson, today's register, and the teaching tiles.
//     Gated on the teacher ROLE, because that is the server's own gate on
//     /teacher-scope/* (D32). Nothing in it is fetched for anyone else.
//   SCHOOL band — enrolment, fees, attendance today, and what needs the
//     head's attention. Gated on `dashboard.read`, the endpoint's permission.
//
// Someone holding both (an owner who also teaches) sees both. Everything below
// the bands is still offered on permission, never on a role name.
//
// D30 still holds for every band: say nothing rather than print a placeholder
// pretending to be data.

const DAY_MS = 86_400_000;

/** What each dashboard alert means to a head, in their words. */
const ALERT_COPY: Record<DashboardAlertType, (count: number) => { label: string; icon: IconName }> = {
  overdue_fees: (n) => ({
    label: `${n} famil${n === 1 ? "y owes" : "ies owe"} overdue fees`,
    icon: "alert-circle-outline",
  }),
  pending_report_card_approval: (n) => ({
    label: `${n} report card${n === 1 ? "" : "s"} waiting for your approval`,
    icon: "document-text-outline",
  }),
  pending_staff_invitations: (n) => ({
    label: `${n} staff invitation${n === 1 ? "" : "s"} not yet accepted`,
    icon: "mail-unread-outline",
  }),
  term_health: (n) => ({
    label: `${n} thing${n === 1 ? "" : "s"} to fix in this term's setup`,
    icon: "construct-outline",
  }),
  // Phase 9 / CP7.1 — admission applications not yet looked at.
  new_admission_applications: (n) => ({
    label: `${n} new admission application${n === 1 ? "" : "s"}`,
    icon: "person-add-outline",
  }),
  // Phase 9 / CP8.1 — parents' messages addressed to this person, unread.
  unread_messages: (n) => ({
    label: `${n} unread message${n === 1 ? "" : "s"} from parents`,
    icon: "chatbubbles-outline",
  }),
  // CP8.2 — conversations flagged for the owner and admins.
  flagged_messages: (n) => ({
    label: `${n} flagged conversation${n === 1 ? "" : "s"}`,
    icon: "flag-outline",
  }),
  // 2026-10-19 — store items at or below their reorder level.
  low_stock_items: (n) => ({
    label: `${n} store item${n === 1 ? " is" : "s are"} running low`,
    icon: "cube-outline",
  }),
  // 2026-10-24 — people who asked, from the app, for their account to be deleted.
  account_deletion_requests: (n) => ({
    label: `${n} account deletion request${n === 1 ? "" : "s"}`,
    icon: "person-remove-outline",
  }),
  // 2026-10-25 — the owner has not confirmed the current data protection terms.
  data_protection_unconfirmed: () => ({
    label: "Confirm the updated data protection terms",
    icon: "shield-checkmark-outline",
  }),
};

export default function StaffDashboardScreen() {
  const router = useRouter();
  const { status, principal, staff, signOut } = useSession();
  const menu = useAppMenu();
  const authed = status === "authenticated" && principal === "staff";
  const schoolId = staff?.school.id ?? "";
  const userId = staff?.user.id ?? "";
  const ready = authed && schoolId !== "" && userId !== "";
  const permissions = staff?.permissions ?? [];

  const teacher = isTeacher(staff?.roles);
  const schoolAdmin = isSchoolAdmin(staff?.roles);
  // Mirrors tabs.ts: the workflow service gates on its approver role list
  // (owner/admin + oversight/deputies, Sprint 3) AND the endpoint on the
  // permission, so both must hold.
  const canApprove =
    isReportCardApprover(staff?.roles) &&
    hasPermission(permissions, "report-card.principal-approve");
  const canSeeSchool = hasPermission(permissions, "dashboard.read");
  // The bursar's home (phone-for-every-role.md D1): money figures for someone
  // whose day is money and who holds no school dashboard.
  const canSeeMoney = showsMoneyBand(staff?.roles, permissions);
  const actions = quickActions(permissions);

  // --- teacher band: fetched ONLY for teachers (D32) -----------------------
  const scope = useQuery({
    queryKey: queryKeys.staffScope(schoolId, userId),
    queryFn: staffTeacherScope,
    enabled: ready && teacher,
    staleTime: 60_000,
  });
  const timetable = useQuery({
    queryKey: queryKeys.staffTimetable(schoolId, userId),
    queryFn: () => staffMyTimetable(),
    enabled: ready && teacher,
    staleTime: 5 * 60_000,
  });

  // --- Smart Attendance entry: the server decides who may open it ---------
  // One capability answer for every staff member (gate operators may hold no
  // role or permission that names them). Never persisted: a station or class
  // assignment revoked on the server must not linger in the menu. A failed
  // fetch simply hides the entry; traditional attendance is unaffected.
  const smartAttendance = useQuery({
    queryKey: ["staff", schoolId, userId, "smart-attendance", "access"],
    queryFn: getSmartAttendanceAccess,
    enabled: ready,
    staleTime: 60_000,
    meta: { persist: false },
  });

  // --- school band: fetched ONLY for dashboard.read ------------------------
  // The term chain is shared: the money band needs the same current term.
  const termContext = useTermContext({ schoolId, userId, enabled: ready && (canSeeSchool || canSeeMoney) });
  const termId = termContext.data?.term?.termId ?? "";
  const overview = useQuery({
    queryKey: queryKeys.staffAdminDashboard(schoolId, userId, termId),
    queryFn: () => staffAdminDashboard(termId),
    enabled: ready && canSeeSchool && termId !== "",
    staleTime: 60_000,
  });

  // --- money band: fetched ONLY for the finance dashboard permission -------
  const finance = useQuery({
    queryKey: queryKeys.staffCollections(schoolId, userId, termId),
    queryFn: () => staffFinanceDashboard(termId),
    enabled: ready && canSeeMoney && termId !== "",
    staleTime: 60_000,
  });

  // Hoisted out of the JSX because the grid below has to know which routes
  // these already cover.
  const moneyStats = finance.data ? moneyBand(finance.data) : [];

  const today = serverToday();
  const weekday = isoWeekdayOf(today);

  const nextLesson = useMemo(() => {
    if (weekday === null) return null;
    const nowMinutes = Math.floor((Date.now() % DAY_MS) / 60_000);
    return (
      (timetable.data?.ownLessons ?? [])
        .filter((lesson) => lesson.dayOfWeek === weekday && lesson.slot.endMinute >= nowMinutes)
        .sort((a, b) => a.slot.startMinute - b.slot.startMinute)[0] ?? null
    );
  }, [timetable.data, weekday]);

  if (status === "locked") return <Redirect href="/unlock" />;
  if (!authed) return <Redirect href="/login" />;

  const data = scope.data;
  const canSeeCollections = hasPermission(permissions, "finance.dashboard.read");
  const teachesSubjects = Object.values(data?.subjectsByArm ?? {}).some((s) => s.length > 0);
  const formArms = (data?.classArms ?? []).filter((arm) =>
    (data?.formTeacherArmIds ?? []).includes(arm.id),
  );

  // Signed in automatically where possible, and the plain link otherwise —
  // a handoff is never worse than the link it replaced.
  function openOnWeb(path: string): void {
    void signedInWebUrl(path, (next) => staffWebHandoff(next)).then((url) => {
      if (url) void Linking.openURL(url);
    });
  }
  const webConfigured = webUrl("/") !== null;

  // ONE list for both the grid below and the app menu (destinations.ts), so
  // the two can never disagree about what this person may open.
  const destinations = staffDestinations({
    roles: staff?.roles,
    permissions,
    formArms,
    teachesSubjects,
    housesHostels: data?.housesHostels ?? false,
    smartAttendanceAccess: hasSmartAttendanceAccess(smartAttendance.data),
    webConfigured,
  });

  function openDestination(destination: Destination): void {
    if (destination.route) router.push(destination.route);
    else if (destination.web) openOnWeb(destination.web);
  }

  // Anything the money band already offers is dropped from the full grid, so
  // one screen is never two tiles. Without this a bursar saw "Who owes",
  // "Receipts" and "Log an expense" twice each (found on a device,
  // 2026-09-25) — the band and the grid are built from different lists and
  // neither knew about the other.
  const moneyRoutes = canSeeMoney
    ? [...moneyStats.map((stat) => stat.route), ...actions.map((action) => action.route)]
    : [];
  const visible = dedupeByRoute(destinations, moneyRoutes);
  const roleName = staff?.roles?.[0]?.name ?? "Staff";
  const hasToday = teacher && (nextLesson !== null || formArms.length > 0);
  const school = overview.data;
  const alerts = (school?.needsYouToday ?? []).filter((alert) => alert.count > 0);

  return (
    <Screen>
      <ScrollView contentContainerStyle={styles.content} showsVerticalScrollIndicator={false}>
        <SchoolBadge principal="staff" name={staff?.school.name} />
        <ScreenHeader
          featured
          highlight={staff?.user.firstName}
          title={`${greeting(new Date().getHours())}${staff ? `, ${staff.user.firstName}` : ""}`}
          subtitle={formatToday(today)}
          action={<MenuButton onPress={menu.open} />}
        />

        {/* ---- Owner/admin: setup progress and the logo reminder, as on the
            website's dashboard (pre-build audit, 2026-10-14) ---- */}
        {schoolAdmin && staff ? (
          <>
            <SetupProgressCard schoolId={schoolId} userId={userId} school={staff.school} />
            <LogoReminderCard school={staff.school} />
          </>
        ) : null}

        {/* ---- MONEY band (finance.dashboard.read, no school dashboard) ---- */}
        {canSeeMoney && actions.length > 0 ? (
          <>
            <SectionHeader title="Money" note={finance.data?.termName ?? null} />
            <TileGrid>
              {actions.map((action) => (
                <ActionTile
                  key={action.key}
                  icon={action.icon}
                  label={action.label}
                  hint={null}
                  onPress={() => router.push(action.route as never)}
                />
              ))}
            </TileGrid>
          </>
        ) : null}

        {canSeeMoney && finance.isPending && termId !== "" ? <Skeleton lines={3} /> : null}
        {canSeeMoney && termContext.data?.failure ? (
          <Notice tone="warning">
            There is no current term, so this term&apos;s figures can&apos;t be shown. Ask an
            administrator to set the current term.
          </Notice>
        ) : null}
        {canSeeMoney && finance.isError && !finance.data ? (
          <LoadError error={finance.error} what="this term's figures" />
        ) : null}
        {finance.data ? (
          <Card style={styles.band}>
            {moneyStats.map((stat) => (
              <StatRow
                key={stat.key}
                icon={stat.icon}
                value={stat.value}
                label={stat.label}
                {...(stat.tone ? { tone: stat.tone } : {})}
                {...(stat.route ? { onPress: () => router.push(stat.route as never) } : {})}
              />
            ))}
          </Card>
        ) : null}

        {/* ---- SCHOOL band (dashboard.read) ---- */}
        {canSeeSchool && termContext.data?.failure ? (
          <Notice tone="warning">
            There is no current term, so the school figures can&apos;t be shown. Set the current
            term on the website.
          </Notice>
        ) : null}

        {canSeeSchool && (overview.isPending && termId !== "") ? <Skeleton lines={4} /> : null}

        {school ? (
          <>
            <SectionHeader title="Your school" note={school.termName} />
            <View style={styles.metrics}>
              <StatRow
                presentation="tile"
                icon="people-outline"
                figure={String(school.enrolled.count)}
                value={`${school.enrolled.count} students`}
                label={
                  school.enrolled.previousTermCount === null
                    ? "Enrolled this term"
                    : `Enrolled · ${school.enrolled.previousTermCount} last term`
                }
              />
              {/* Finance visibility: fees is null unless this viewer may see
                  amounts; SUMMARY viewers get counts, no amounts. */}
              {school.fees ? (
                <StatRow
                  presentation="tile"
                  icon="wallet-outline"
                  figure={`${school.fees.percent}%`}
                  value={`${school.fees.percent}% of fees collected`}
                  label={`${formatKobo(school.fees.collected)} of ${formatKobo(school.fees.billed)}`}
                  onPress={canSeeCollections ? () => router.push("/staff/collections") : undefined}
                />
              ) : school.financeSummary ? (
                <StatRow
                  presentation="tile"
                  icon="wallet-outline"
                  figure={String(school.financeSummary.paidCount)}
                  value={`${school.financeSummary.paidCount} paid in full`}
                  label={`${school.financeSummary.debtorCount} still owing — counts only`}
                />
              ) : null}
              {school.attendanceToday.totalMarked > 0 ? (
                <StatRow
                presentation="tile"
                  icon="checkmark-done-outline"
                  figure={`${school.attendanceToday.percentPresent}%`}
                  value={`${school.attendanceToday.percentPresent}% present today`}
                  label={`${school.attendanceToday.presentCount} present, ${school.attendanceToday.absentCount} absent`}
                />
              ) : null}
              {school.outstanding && school.outstanding.debtorCount > 0 ? (
                <StatRow
                presentation="tile"
                  icon="alert-circle-outline"
                  tone="warning"
                  figure={formatKobo(school.outstanding.amount)}
                  value={`${formatKobo(school.outstanding.amount)} outstanding`}
                  label={`${school.outstanding.debtorCount} famil${
                    school.outstanding.debtorCount === 1 ? "y" : "ies"
                  } owing`}
                  onPress={canSeeCollections ? () => router.push("/staff/collections/debtors") : undefined}
                />
              ) : null}
            </View>

            {alerts.length > 0 ? (
              <>
                <SectionHeader title="Needs you" />
                <Card style={styles.band}>
                  {alerts.map((alert) => {
                    const copy = ALERT_COPY[alert.type](alert.count);
                    // Report card approval (CP4b) and messages (CP11.1) are
                    // on the phone; every other alert opens on the website.
                    const inAppRoute = alertInAppRoute(alert.type, {
                      canApprove,
                      canCheckTermHealth:
                        canReadCompleteness(staff?.roles) &&
                        hasPermission(permissions, "reports.completeness.read"),
                      canReadMessages: hasPermission(permissions, "messages.read"),
                      canOverseeMessages: hasPermission(permissions, "messages.oversee"),
                    });
                    const inApp = inAppRoute !== null;
                    return (
                      <StatRow
                        key={alert.type}
                        icon={copy.icon}
                        tone="warning"
                        value={copy.label}
                        label={
                          inApp
                            ? "Review now"
                            : webConfigured
                              ? "Open on the website"
                              : "Handled on the website"
                        }
                        onPress={
                          inApp
                            ? () => router.push(inAppRoute as never)
                            : webConfigured
                              ? () => openOnWeb(alert.href)
                              : undefined
                        }
                      />
                    );
                  })}
                </Card>
              </>
            ) : null}
          </>
        ) : null}

        {/* ---- TEACHER band (teacher role, D32) ---- */}
        {teacher && scope.isError && !data ? (
          <LoadError error={scope.error} what="your classes" />
        ) : null}

        {hasToday ? (
          <>
            <SectionHeader title="Your day" />
            <Card style={styles.band}>
              {nextLesson ? (
                <StatRow
                  icon="time-outline"
                  value={`${nextLesson.subjectName} · ${formatMinuteOfDay(nextLesson.slot.startMinute)}`}
                  label={`Next lesson · ${nextLesson.className}`}
                  onPress={() => router.push("/staff/timetable")}
                />
              ) : null}
              {formArms.map((arm) => (
                <StatRow
                  key={arm.id}
                  icon="clipboard-outline"
                  value={arm.name}
                  label="Take today's register"
                  tone="warning"
                  onPress={() => router.push(`/staff/attendance/${arm.id}`)}
                />
              ))}
            </Card>
          </>
        ) : null}

        {teacher && scope.isPending ? <Skeleton lines={3} /> : null}

        {visible.length === 0 ? (
          <EmptyState
            icon="school-outline"
            title="Nothing assigned yet"
            body="Your account doesn't have any jobs set up on the phone. Ask your school administrator."
          />
        ) : (
          <>
            <SectionHeader title="Everything you do" />
            <TileGrid>
              {visible.map((destination) => (
                <ActionTile
                  key={destination.key}
                  icon={destination.icon}
                  label={destination.label}
                  hint={destination.hint ?? null}
                  onPress={() => openDestination(destination)}
                />
              ))}
            </TileGrid>
          </>
        )}

        {canSeeSchool && !webConfigured ? (
          <Body muted>{WEB_NOT_CONFIGURED_MESSAGE}</Body>
        ) : null}
        <PushStatusNotice />
      </ScrollView>

      <AppMenu
        visible={menu.visible}
        onClose={menu.close}
        destinations={destinations}
        person={{
          name: staff ? `${staff.user.firstName} ${staff.user.lastName}` : "Staff",
          detail: [roleName, staff?.school.name].filter(Boolean).join(" · "),
        }}
        onSignOut={() => void signOut()}
      />
    </Screen>
  );
}

const styles = StyleSheet.create({
  content: { gap: spacing.md, paddingBottom: spacing.xl },
  band: { gap: spacing.sm },
  metrics: { flexDirection: "row", flexWrap: "wrap", gap: 12 },
});
