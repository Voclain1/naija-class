import { RefreshControl, ScrollView, StyleSheet } from "react-native";
import { Redirect, Stack, useLocalSearchParams, useRouter } from "expo-router";
import { useQuery } from "@tanstack/react-query";

import { EmptyState, ListRow, ScreenHeader, Skeleton, StatRow } from "../../../../src/components/layout";
import { LoadError } from "../../../../src/components/load-error";
import { Button, Caption, Notice, Screen } from "../../../../src/components/ui";
import { useSession } from "../../../../src/lib/auth/session";
import {
  getClassroomConfirmation,
  type PresenceClassroomStudent,
} from "../../../../src/lib/smart-attendance/api";
import { spacing } from "../../../../src/theme/tokens";

// Classroom confirmation for one assigned class (Phase 1, 2026-12-16).
//
// The server only opens this for the arm's form teacher (or owner/admin).
// Each student shows the two checkpoints side by side and never merged:
// the classroom register mark, and the separate gate record. "Not confirmed
// yet" and "no gate record" are honest states — neither is an absence.
// Marking still happens in the class register until Phase 2 adds QR and
// quick-roster confirmation here.

function timeOf(iso: string | null): string | null {
  if (!iso) return null;
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return null;
  return date.toLocaleTimeString("en-NG", {
    timeZone: "Africa/Lagos",
    hour: "numeric",
    minute: "2-digit",
  });
}

function classroomLine(student: PresenceClassroomStudent): string {
  if (!student.classroomStatus) return "Classroom: not confirmed yet";
  const label = {
    PRESENT: "Present",
    ABSENT: "Absent",
    LATE: "Late",
    EXCUSED: "Excused",
  }[student.classroomStatus];
  const at = timeOf(student.confirmedAt);
  const by = student.confirmedByName ? ` by ${student.confirmedByName}` : "";
  return `Classroom: ${label}${at ? ` · ${at}` : ""}${by}`;
}

function gateLine(student: PresenceClassroomStudent): string {
  const arrived = timeOf(student.gateArrivedAt);
  if (!arrived) return "Gate: no arrival recorded";
  const late = student.gateLateMinutes != null && student.gateLateMinutes > 0
    ? ` · ${student.gateLateMinutes} min late`
    : "";
  return `Gate: arrived ${arrived}${late}`;
}

export default function ClassroomConfirmationScreen() {
  const router = useRouter();
  const { armId } = useLocalSearchParams<{ armId: string }>();
  const { status, principal, staff } = useSession();
  const authed = status === "authenticated" && principal === "staff" && staff != null;
  const schoolId = staff?.school.id ?? "";
  const userId = staff?.user.id ?? "";

  const query = useQuery({
    queryKey: ["staff", schoolId, userId, "smart-attendance", "classroom", armId],
    queryFn: () => getClassroomConfirmation(armId ?? ""),
    enabled: authed && typeof armId === "string" && armId !== "",
    staleTime: 30_000,
    meta: { persist: false },
  });
  const data = query.data;
  const students = data?.students ?? [];
  const confirmed = students.filter((s) => s.classroomStatus !== null).length;
  const gateArrived = students.filter((s) => s.gateArrivedAt !== null).length;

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
          title={data ? `${data.classArm.name} — classroom confirmation` : "Classroom confirmation"}
          subtitle={data ? `${data.classArm.classLevelName} · ${data.day}` : "Your assigned class"}
        />

        {query.isLoading ? (
          <Skeleton lines={6} />
        ) : query.isError ? (
          <LoadError error={query.error} what="this class" onRetry={() => void query.refetch()} />
        ) : students.length === 0 ? (
          <EmptyState
            icon="people-outline"
            title="No students on this register yet"
            body="Students enrolled in this class for the current term appear here for classroom confirmation."
          />
        ) : (
          <>
            <StatRow icon="checkbox-outline" label="Confirmed in class" value={`${confirmed} of ${students.length}`} />
            <StatRow icon="scan-outline" label="Recorded at the gate" value={`${gateArrived} of ${students.length}`} />
            {confirmed < students.length ? (
              <Notice tone="warning">
                {students.length - confirmed} student{students.length - confirmed === 1 ? "" : "s"} not
                confirmed in class yet. A gate record alone does not confirm classroom attendance.
              </Notice>
            ) : null}
            <Button
              title="Open class register to mark"
              onPress={() => router.push(`/staff/attendance/${armId}`)}
            />
            {students.map((student) => (
              <ListRow
                key={student.studentId}
                icon={student.classroomStatus ? "checkmark-circle-outline" : "ellipse-outline"}
                title={student.displayName}
                subtitle={`${classroomLine(student)}\n${gateLine(student)}`}
                meta={student.admissionNumber}
              />
            ))}
            <Caption>
              Gate and classroom are separate records. No gate record does not mean a student is absent, and
              a gate arrival does not mark the register.
            </Caption>
          </>
        )}
      </ScrollView>
    </Screen>
  );
}

const styles = StyleSheet.create({
  content: { gap: spacing.md, paddingVertical: spacing.md },
});
