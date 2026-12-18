import { RefreshControl, ScrollView, StyleSheet } from "react-native";
import { Redirect, useRouter } from "expo-router";
import { useQuery } from "@tanstack/react-query";

import {
  getMyTimetable,
  getStudentMe,
  listStudentAttendance,
  listStudentResults,
  studentAnnouncements,
} from "../../src/lib/api/student-portal";
import { queryKeys } from "../../src/lib/query/keys";
import { useSession } from "../../src/lib/auth/session";
import { AppMenu, MenuButton, useAppMenu } from "../../src/components/app-menu";
import { studentDestinations } from "../../src/lib/navigation/destinations";
import { serverToday } from "../../src/lib/staff/server-date";
import { studentHomework } from "../../src/lib/api/student-portal";
import { CallSchool } from "../../src/components/call-school";
import { isoWeekdayOf, greeting, nowMinutesOfDay } from "../../src/lib/when";
import {
  describeLesson,
  formatHundredths,
  latestAttendance,
  latestResult,
  nextLesson,
} from "../../src/lib/family/today";
import { spacing } from "../../src/theme/tokens";
import { Button, Caption, Card, CenteredMessage, Notice, Screen } from "../../src/components/ui";
import { useTheme } from "../../src/theme/theme-provider";
import { ListRow, ScreenHeader, SectionHeader, Skeleton, StatRow } from "../../src/components/layout";
import { SchoolBadge } from "../../src/components/school-badge";
import { FreshnessLabel } from "../../src/components/freshness-label";
import { PushStatusNotice } from "../../src/components/push-status-notice";
import { AccountDeletionCard } from "../../src/components/account-deletion-card";

// A student's home, redesigned (D6): "what do I have today" first — the next
// lesson, homework due, how their attendance stands and their newest result
// — then the screens themselves: timetable, homework/assignments, results
// and announcements first.
//
// No fees and no health on this dashboard, by decision (2026-12-19 audit):
// fees are the parent/guardian's surface, and health records are
// owner/admin/health-officer only (#630). A child should not be the person
// who carries a balance or a health record around school on a phone.
//
// Every figure here is the server's: percentages arrive as integer hundredths
// and are only formatted. The home computes nothing.

export default function MyHomeScreen() {
  const { status, principal, student: sessionStudent, signOut } = useSession();
  const menu = useAppMenu();
  const router = useRouter();
  const { colors } = useTheme();
  const enabled = status === "authenticated" && principal === "student";

  const meQuery = useQuery({ queryKey: queryKeys.me, queryFn: getStudentMe, enabled });
  const timetable = useQuery({
    queryKey: queryKeys.myTimetable,
    queryFn: getMyTimetable,
    enabled,
    staleTime: 60 * 60_000,
  });
  const attendance = useQuery({
    queryKey: queryKeys.myAttendance,
    queryFn: listStudentAttendance,
    enabled,
    staleTime: 30 * 60_000,
  });
  const results = useQuery({
    queryKey: queryKeys.myResults,
    queryFn: listStudentResults,
    enabled,
    staleTime: 30 * 60_000,
  });
  // Homework has the shortest staleTime on this screen, deliberately:
  // every other figure here keeps for the day, while "due tomorrow" does not.
  const homework = useQuery({
    queryKey: queryKeys.myHomework,
    queryFn: studentHomework,
    enabled,
    staleTime: 60_000,
  });
  const announcements = useQuery({
    queryKey: queryKeys.myAnnouncements,
    queryFn: studentAnnouncements,
    enabled,
    staleTime: 60 * 60_000,
  });

  // B9 again, on the student's side: nothing is pushed when homework is set,
  // so this line on the screen they already open is the whole notification.
  // Overdue outranks due-soon, and silence when there is neither.
  const homeworkItems = homework.data?.data ?? [];
  const overdueCount = homeworkItems.filter((item) => item.overdue).length;
  const dueSoonCount = homework.data?.dueSoonCount ?? 0;
  const homeworkLine =
    overdueCount > 0
      ? {
          value: `${overdueCount} overdue`,
          label: overdueCount === 1 ? "1 piece of homework is late" : "Homework past its due date",
          overdue: true,
        }
      : dueSoonCount > 0
        ? { value: `${dueSoonCount} due soon`, label: "Homework due today or tomorrow", overdue: false }
        : null;

  if (status === "locked") return <Redirect href="/unlock" />;
  if (status === "guest") return <Redirect href="/login" />;
  if (status === "authenticated" && principal !== "student") return <Redirect href="/students" />;

  // Prefer the freshly fetched profile, fall back to what sign-in put in
  // memory. Either can be absent on a cold, offline start.
  const student = meQuery.data?.student ?? sessionStudent;
  const school = meQuery.data?.school ?? null;
  const enrollment = student?.currentEnrollment ?? null;

  const today = serverToday();
  const lesson = nextLesson(timetable.data, isoWeekdayOf(today), nowMinutesOfDay());
  const term = latestAttendance(attendance.data?.data ?? []);
  const newest = latestResult(results.data?.data ?? []);
  const latestAnnouncement =
    [...(announcements.data?.data ?? [])].sort(
      (x, y) => new Date(y.createdAt).getTime() - new Date(x.createdAt).getTime(),
    )[0] ?? null;
  const unreadAnnouncements = announcements.data?.unreadCount ?? 0;
  // A failed sub-query with no cached copy must not read as an empty fact:
  // before this, a dead connection rendered "No more lessons today" and
  // silently dropped homework/attendance/results (2026-12-19 audit).
  const partialFailure =
    (timetable.isError && !timetable.data) ||
    (homework.isError && !homework.data) ||
    (attendance.isError && !attendance.data) ||
    (results.isError && !results.data) ||
    (announcements.isError && !announcements.data);
  const refreshing =
    meQuery.isRefetching ||
    timetable.isRefetching ||
    homework.isRefetching ||
    attendance.isRefetching ||
    results.isRefetching ||
    announcements.isRefetching;
  const refreshAll = () => {
    void Promise.all([
      meQuery.refetch(),
      timetable.refetch(),
      homework.refetch(),
      attendance.refetch(),
      results.refetch(),
      announcements.refetch(),
    ]);
  };

  return (
    <Screen>
      <ScrollView
        contentContainerStyle={styles.content}
        refreshControl={
          <RefreshControl refreshing={refreshing} onRefresh={refreshAll} tintColor={colors.primary} />
        }
      >
        <SchoolBadge principal="student" name={school?.name} />
        <ScreenHeader
          featured
          title={`${greeting(new Date().getHours())}${student ? `, ${student.firstName}` : ""}`}
          subtitle={enrollment ? enrollment.classArm.name : null}
          action={<MenuButton onPress={menu.open} />}
        />
        <FreshnessLabel updatedAt={meQuery.dataUpdatedAt} />
        {/* Built, not yet released to families (README, phase-6.md): anyone
            signed in here has a build their school gave them for testing.
            Say so plainly instead of implying a public release. Remove this
            notice in the same change that ships the store release. */}
        <Notice>Pilot preview: your school is testing the student app before it is released to families. Everything here is your real school information.</Notice>

        {meQuery.isPending && !student ? <Skeleton lines={4} /> : null}
        {meQuery.isError && !student ? (
          <CenteredMessage>
            <Notice tone="danger">We couldn&apos;t load your details just now. Check your connection and try again.</Notice>
            <Button title="Try again" variant="secondary" onPress={refreshAll} />
          </CenteredMessage>
        ) : null}
        {student && partialFailure ? (
          <Notice tone="warning">
            Some of today&apos;s information could not be loaded, so this page
            may be missing things. Pull down to try again.
          </Notice>
        ) : null}

        {student ? (
          <>
            <SectionHeader title="Today" />
            <Card style={styles.band}>
              {lesson ? (
                <StatRow
                  icon="time-outline"
                  value={describeLesson(lesson)}
                  label="Next lesson"
                  onPress={() => router.push("/me/timetable")}
                />
              ) : timetable.isError && !timetable.data ? (
                <StatRow
                  icon="calendar-outline"
                  value="Timetable not loaded"
                  label="Tap to try loading your timetable"
                  onPress={() => router.push("/me/timetable")}
                />
              ) : (
                <StatRow
                  icon="cafe-outline"
                  value="No more lessons today"
                  label={timetable.data?.className ?? "Your timetable"}
                  onPress={() => router.push("/me/timetable")}
                />
              )}
              {homeworkLine ? (
                <StatRow
                  icon="book-outline"
                  value={homeworkLine.value}
                  label={homeworkLine.label}
                  onPress={() => router.push("/me/homework")}
                  {...(homeworkLine.overdue ? { tone: "warning" as const } : {})}
                />
              ) : null}
              {term ? (
                <StatRow
                  icon="checkbox-outline"
                  value={formatHundredths(term.attendanceRate) ?? "—"}
                  label={`Attendance · ${term.termName}`}
                  onPress={() => router.push("/me/attendance")}
                />
              ) : null}
              {newest ? (
                <StatRow
                  icon="ribbon-outline"
                  value={formatHundredths(newest.overallAverage) ?? newest.termName}
                  label={`${newest.termName} results are ready`}
                  onPress={() => router.push("/me/results")}
                />
              ) : null}
              {latestAnnouncement ? (
                <StatRow
                  icon="megaphone-outline"
                  value={latestAnnouncement.title}
                  label={
                    unreadAnnouncements > 0
                      ? `${unreadAnnouncements} new from the school`
                      : "Latest from the school"
                  }
                  onPress={() => router.push("/me/announcements")}
                />
              ) : null}
            </Card>
          </>
        ) : null}

        <SectionHeader title="Your school work" />
        <ListRow icon="calendar-outline" title="My timetable" subtitle="Your class's published timetable" onPress={() => router.push("/me/timetable")} />
        <ListRow icon="book-outline" title="My homework" subtitle="Work your teachers have set, and when it is due" onPress={() => router.push("/me/homework")} />
        <ListRow icon="ribbon-outline" title="My results" subtitle="Report cards the school has released" onPress={() => router.push("/me/results")} />
        <ListRow icon="megaphone-outline" title="From the school" subtitle={unreadAnnouncements > 0 ? `${unreadAnnouncements} new announcement${unreadAnnouncements === 1 ? "" : "s"}` : "Announcements from your school"} onPress={() => router.push("/me/announcements")} />
        <ListRow icon="checkbox-outline" title="My attendance" subtitle="How many days you were present" onPress={() => router.push("/me/attendance")} />
        <ListRow icon="today-outline" title="School calendar" subtitle="Holidays, exams and events" onPress={() => router.push("/me/calendar")} />
        <ListRow icon="library-outline" title="My library" subtitle="Books you have out, and reading for your class" onPress={() => router.push("/me/library")} />
        <ListRow icon="id-card-outline" title="My ID card" subtitle="Your school ID card, with its check code" onPress={() => router.push("/me/id-card")} />
        <ListRow icon="help-circle-outline" title="Help" subtitle="Talk to someone, or call the school" onPress={() => router.push("/me/help")} />

        {/* The AI tutor is Phase 7 and honestly labelled: it needs curriculum
            grounding to be worth anything, and that is a vendor decision, not
            a screen. A shallow chatbot here would teach a student the feature
            is useless. */}
        <SectionHeader title="Coming soon" />
        <ListRow icon="sparkles-outline" title="Ask about your work" subtitle="Help with a topic you're stuck on — not ready yet" onPress={() => router.push("/me/tutor")} />

        {student ? (
          <>
            <SectionHeader title="Signing in again" />
            <Card style={styles.band}>
              {/* The two things a child needs to sign in on a new phone,
                  shown while they are still signed in — nobody else in their
                  life is likely to know the school code. */}
              <StatRow icon="id-card-outline" value={student.admissionNumber} label="Admission number" />
              {school ? <StatRow icon="school-outline" value={school.slug} label="School code" /> : null}
            </Card>
            <Caption>Keep these somewhere safe.</Caption>
          </>
        ) : null}
        {/* D12. A student with a problem should not have to find the number
            either — and the only contact this app offers anyone is the school
            itself, never a member of staff directly (D11). */}
        {school?.phone ? <CallSchool phone={school.phone} /> : null}
        <PushStatusNotice />
        <AccountDeletionCard />
      </ScrollView>

      <AppMenu
        visible={menu.visible}
        onClose={menu.close}
        destinations={studentDestinations()}
        person={{
          name: student ? `${student.firstName} ${student.lastName}` : "Student",
          detail: ["Student", school?.name].filter(Boolean).join(" · "),
        }}
        onSignOut={() => void signOut()}
      />
    </Screen>
  );
}

const styles = StyleSheet.create({
  content: { gap: spacing.sm, paddingBottom: spacing.xl },
  band: { gap: spacing.xs },
});
