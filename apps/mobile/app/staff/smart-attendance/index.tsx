import { RefreshControl, ScrollView, StyleSheet } from "react-native";
import { Redirect, Stack, useRouter } from "expo-router";
import { useQuery } from "@tanstack/react-query";

import { EmptyState, ListRow, ScreenHeader, SectionHeader, Skeleton } from "../../../src/components/layout";
import { LoadError } from "../../../src/components/load-error";
import { Caption, Notice, Screen } from "../../../src/components/ui";
import { useSession } from "../../../src/lib/auth/session";
import {
  getSmartAttendanceAccess,
  hasSmartAttendanceAccess,
} from "../../../src/lib/smart-attendance/api";
import { spacing } from "../../../src/theme/tokens";

// Smart Attendance home (Phase 1, 2026-12-16).
//
// Two checkpoints, kept visibly separate: the gate (authorised station
// operators scan ID cards for arrival/departure) and classroom confirmation
// (the form teacher confirms their assigned class). What renders here is
// exactly what GET /smart-attendance/access grants — the server decides, this
// screen never guesses from a role name. A gate arrival is not classroom
// attendance, and no gate record is not an absence.

export default function SmartAttendanceHomeScreen() {
  const router = useRouter();
  const { status, principal, staff } = useSession();
  const authed = status === "authenticated" && principal === "staff" && staff != null;
  const schoolId = staff?.school.id ?? "";
  const userId = staff?.user.id ?? "";

  const query = useQuery({
    queryKey: ["staff", schoolId, userId, "smart-attendance", "access"],
    queryFn: getSmartAttendanceAccess,
    enabled: authed,
    staleTime: 60_000,
    meta: { persist: false },
  });
  const access = query.data;

  if (status === "locked") return <Redirect href="/unlock" />;
  if (!authed) return <Redirect href="/login" />;

  return (
    <Screen>
      <Stack.Screen options={{ headerShown: true, headerTitle: "" }} />
      <ScrollView
        contentContainerStyle={styles.content}
        refreshControl={
          <RefreshControl refreshing={query.isRefetching} onRefresh={() => void query.refetch()} />
        }
      >
        <ScreenHeader
          title="Smart Attendance"
          subtitle="Gate check-in and classroom confirmation — two separate records"
        />

        {query.isLoading ? (
          <Skeleton lines={5} />
        ) : query.isError ? (
          <LoadError error={query.error} what="your Smart Attendance access" onRetry={() => void query.refetch()} />
        ) : !hasSmartAttendanceAccess(access) ? (
          <EmptyState
            icon="scan-outline"
            title="No Smart Attendance access yet"
            body="Gate scanning needs a station assignment, and classroom confirmation needs a form class. An owner or admin can assign either. Your class register works as before."
          />
        ) : access ? (
          <>
            {!access.platformEnabled || !access.enabled ? (
              <Notice tone="warning">
                Gate scanning is not switched on for this school yet. Classroom confirmation and your class
                register still work; an owner or admin controls the gate switch.
              </Notice>
            ) : null}

            {access.gateStations.length > 0 ? (
              <>
                <SectionHeader title="Gate" />
                <ListRow
                  icon="scan-outline"
                  title="Gate scanner"
                  subtitle={access.gateStations.map((station) => station.name).join(" · ")}
                  onPress={() => router.push("/staff/smart-attendance/gate")}
                />
              </>
            ) : null}

            {access.classroomArms.length > 0 ? (
              <>
                <SectionHeader title="Classroom confirmation" />
                {access.classroomArms.map((arm) => (
                  <ListRow
                    key={arm.id}
                    icon="checkbox-outline"
                    title={arm.name}
                    subtitle={`${arm.classLevelName} · confirm who is in class today`}
                    onPress={() => router.push(`/staff/smart-attendance/classroom/${arm.id}`)}
                  />
                ))}
                <Caption>
                  Classroom confirmation is your class register. It stays separate from the gate record — a
                  student can be recorded at the gate and still need confirming in class.
                </Caption>
              </>
            ) : null}

            {access.overview ? (
              <>
                <SectionHeader title="School overview" />
                <ListRow
                  icon="people-outline"
                  title="Today at the gate"
                  subtitle="Arrivals, late records and exceptions across the school"
                  onPress={() => router.push("/staff/smart-attendance/today")}
                />
              </>
            ) : null}

            <SectionHeader title="Your card" />
            <ListRow
              icon="qr-code-outline"
              title="My QR code"
              subtitle="Your rotating staff code for the gate"
              onPress={() => router.push("/staff/smart-attendance/credential")}
            />

            {access.administer ? (
              <Caption>
                Policy, stations, schedules and reports are managed on the website under Smart Attendance.
              </Caption>
            ) : null}
          </>
        ) : null}
      </ScrollView>
    </Screen>
  );
}

const styles = StyleSheet.create({
  content: { gap: spacing.md, paddingVertical: spacing.md },
});
