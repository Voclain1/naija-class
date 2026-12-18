import { useCallback, useRef, useState } from "react";
import { RefreshControl, ScrollView, StyleSheet, View } from "react-native";
import { CameraView, useCameraPermissions } from "expo-camera";
import * as Crypto from "expo-crypto";
import * as Haptics from "expo-haptics";
import { Redirect, Stack, useLocalSearchParams, useRouter } from "expo-router";
import { useQuery, useQueryClient } from "@tanstack/react-query";

import { TextField } from "../../../../src/components/form";
import { EmptyState, ListRow, ScreenHeader, Skeleton, StatRow } from "../../../../src/components/layout";
import { LoadError } from "../../../../src/components/load-error";
import { Body, Button, Caption, Card, Notice, Screen } from "../../../../src/components/ui";
import { ApiNetworkError } from "../../../../src/lib/api/client";
import { useSession } from "../../../../src/lib/auth/session";
import {
  confirmClassroomQr,
  confirmClassroomRoster,
  getClassroomConfirmation,
  type ClassroomConfirmResult,
  type PresenceClassroomStudent,
} from "../../../../src/lib/smart-attendance/api";
import {
  describeConfirmError,
  describeConfirmResult,
  selectAllUnmarked,
  selectableStudents,
  sourceLabel,
  toggleSelection,
  type Feedback,
} from "../../../../src/lib/smart-attendance/classroom-confirmation";
import { useTheme } from "../../../../src/theme/theme-provider";
import { radii, spacing } from "../../../../src/theme/tokens";

// Classroom confirmation for one assigned class (Phase 1 view, Phase 2
// writes, 2026-12-16).
//
// The server only opens this for the arm's form teacher (or owner/admin).
// Each student shows the two checkpoints side by side and never merged:
// the classroom register mark (with the source that made it), and the
// separate gate record. "Not confirmed yet" and "no gate record" are
// honest states — neither is an absence.
//
// Confirmation happens two ways, both server-confirmed before any success
// is shown: scanning the student's existing ID card, or a reviewed
// quick-roster selection. Opening this screen confirms nobody. A network
// failure keeps the exact request (same idempotency id) for a safe retry;
// nothing is ever shown as confirmed offline.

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
  const source = sourceLabel(student.confirmationSource);
  const at = timeOf(student.confirmedAt);
  const by = student.confirmedByName ? ` by ${student.confirmedByName}` : "";
  return `Classroom: ${label}${source ? ` ${source}` : ""}${at ? ` · ${at}` : ""}${by}`;
}

function gateLine(student: PresenceClassroomStudent): string {
  const arrived = timeOf(student.gateArrivedAt);
  if (!arrived) return "Gate: no arrival recorded";
  const late = student.gateLateMinutes != null && student.gateLateMinutes > 0
    ? ` · ${student.gateLateMinutes} min late`
    : "";
  return `Gate: arrived ${arrived}${late}`;
}

type Mode = "roster" | "scan" | "review";

export default function ClassroomConfirmationScreen() {
  const router = useRouter();
  const queryClient = useQueryClient();
  const { colors } = useTheme();
  const { armId } = useLocalSearchParams<{ armId: string }>();
  const { status, principal, staff } = useSession();
  const authed = status === "authenticated" && principal === "staff" && staff != null;
  const schoolId = staff?.school.id ?? "";
  const userId = staff?.user.id ?? "";

  const [mode, setMode] = useState<Mode>("roster");
  const [feedback, setFeedback] = useState<Feedback | null>(null);
  const [batchResults, setBatchResults] = useState<ClassroomConfirmResult[] | null>(null);
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  const [manual, setManual] = useState("");
  const [busy, setBusy] = useState(false);
  const [permission, requestPermission] = useCameraPermissions();
  // The exact unanswered request, retained across a network failure so the
  // retry replays server-side instead of confirming twice.
  const pendingQr = useRef<{ id: string; credential: string } | null>(null);
  const pendingBatch = useRef<{ id: string; studentIds: string[] } | null>(null);
  const lastScanRef = useRef<{ credential: string; at: number } | null>(null);

  const queryKey = ["staff", schoolId, userId, "smart-attendance", "classroom", armId];
  const query = useQuery({
    queryKey,
    queryFn: () => getClassroomConfirmation(armId ?? ""),
    enabled: authed && typeof armId === "string" && armId !== "",
    staleTime: 30_000,
    meta: { persist: false },
  });
  const data = query.data;
  const students = data?.students ?? [];
  const confirmed = students.filter((s) => s.classroomStatus !== null).length;
  const gateArrived = students.filter((s) => s.gateArrivedAt !== null).length;
  const writesEnabled = data?.enabled === true && data?.platformEnabled === true;
  const unmarked = selectableStudents(students);
  const selectedStudents = students.filter((s) => selected.has(s.studentId));

  const buzz = useCallback(async (ok: boolean) => {
    await Haptics.notificationAsync(
      ok ? Haptics.NotificationFeedbackType.Success : Haptics.NotificationFeedbackType.Error,
    ).catch(() => undefined);
  }, []);

  const refresh = useCallback(async () => {
    await queryClient.invalidateQueries({ queryKey });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [queryClient, schoolId, userId, armId]);

  const submitQr = useCallback(
    async (request: { id: string; credential: string }) => {
      if (!armId || busy) return;
      setBusy(true);
      setFeedback(null);
      try {
        const result = await confirmClassroomQr(armId, request);
        pendingQr.current = null;
        const described = describeConfirmResult(result);
        setFeedback(described);
        await buzz(described.confirmed);
        setManual("");
        await refresh();
      } catch (error) {
        // Keep the exact request for a safe retry only when the server may
        // not have answered; a server refusal starts fresh next scan.
        pendingQr.current = error instanceof ApiNetworkError ? request : null;
        const described = describeConfirmError(error);
        setFeedback(described);
        await buzz(false);
      } finally {
        setBusy(false);
      }
    },
    [armId, busy, buzz, refresh],
  );

  const beginScan = useCallback(
    (credential: string) => {
      const trimmed = credential.trim();
      if (!trimmed || busy || mode !== "scan") return;
      const now = Date.now();
      if (lastScanRef.current?.credential === trimmed && now - lastScanRef.current.at < 4000) return;
      lastScanRef.current = { credential: trimmed, at: now };
      void submitQr({ id: Crypto.randomUUID(), credential: trimmed });
    },
    [busy, mode, submitQr],
  );

  const submitBatch = useCallback(
    async (request: { id: string; studentIds: string[] }) => {
      if (!armId || busy) return;
      setBusy(true);
      setFeedback(null);
      try {
        const batch = await confirmClassroomRoster(armId, request);
        pendingBatch.current = null;
        setBatchResults(batch.results);
        setSelected(new Set());
        setMode("roster");
        const { counts } = batch;
        setFeedback({
          tone: counts.CONFLICT + counts.REJECTED > 0 ? "warning" : "info",
          confirmed: counts.CONFIRMED + counts.ALREADY_CONFIRMED > 0,
          text:
            `${counts.CONFIRMED} confirmed, ${counts.ALREADY_CONFIRMED} already confirmed` +
            (counts.CONFLICT > 0 ? `, ${counts.CONFLICT} in conflict with the register` : "") +
            (counts.REJECTED > 0 ? `, ${counts.REJECTED} rejected` : "") +
            ". Details are listed below.",
        });
        await buzz(counts.CONFLICT + counts.REJECTED === 0);
        await refresh();
      } catch (error) {
        pendingBatch.current = error instanceof ApiNetworkError ? request : null;
        setFeedback(describeConfirmError(error));
        await buzz(false);
      } finally {
        setBusy(false);
      }
    },
    [armId, busy, buzz, refresh],
  );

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
            {feedback ? <Notice tone={feedback.tone}>{feedback.text}</Notice> : null}
            {pendingQr.current ? (
              <Button
                title="Retry that scan"
                loading={busy}
                onPress={() => pendingQr.current && void submitQr(pendingQr.current)}
              />
            ) : null}
            {pendingBatch.current ? (
              <Button
                title="Retry that quick-roster confirmation"
                loading={busy}
                onPress={() => pendingBatch.current && void submitBatch(pendingBatch.current)}
              />
            ) : null}

            {!writesEnabled ? (
              <>
                <Notice tone="warning">
                  Smart Attendance is not switched on for this school yet, so QR and quick-roster
                  confirmation are unavailable. The class register still works as usual.
                </Notice>
                <Button
                  title="Open class register to mark"
                  onPress={() => router.push(`/staff/attendance/${armId}`)}
                />
              </>
            ) : mode === "scan" ? (
              <>
                {permission?.granted ? (
                  <View style={[styles.cameraWrap, { borderColor: colors.border }]}>
                    <CameraView
                      style={styles.camera}
                      facing="back"
                      barcodeScannerSettings={{ barcodeTypes: ["qr"] }}
                      onBarcodeScanned={({ data: scanned }) => beginScan(scanned)}
                    />
                    <Caption style={styles.cameraHint}>
                      {busy ? "Confirming with the server…" : "Point at the student's ID card QR"}
                    </Caption>
                  </View>
                ) : (
                  <Card>
                    <Body>Camera access is off, so scanning is unavailable.</Body>
                    <Caption>
                      {permission?.canAskAgain === false
                        ? "Allow camera access for School Kit in your phone settings, or type the card code below."
                        : "Allow camera access to scan student cards, or type the card code below."}
                    </Caption>
                    {permission?.canAskAgain !== false ? (
                      <Button title="Allow camera" onPress={() => void requestPermission()} />
                    ) : null}
                  </Card>
                )}
                <TextField
                  label="Or type / paste the card code"
                  value={manual}
                  onChangeText={setManual}
                  autoCapitalize="none"
                  placeholder="Card code"
                />
                <Button
                  variant="secondary"
                  title="Use typed code"
                  disabled={!manual.trim() || busy}
                  onPress={() => beginScan(manual)}
                />
                <Button
                  variant="secondary"
                  title="Back to class list"
                  onPress={() => setMode("roster")}
                />
              </>
            ) : mode === "review" ? (
              <Card>
                <Body>Review before confirming</Body>
                <Caption>
                  These {selectedStudents.length} student{selectedStudents.length === 1 ? "" : "s"} will be
                  confirmed present in class by quick roster. Nobody else is changed.
                </Caption>
                {selectedStudents.map((student) => (
                  <Caption key={student.studentId}>
                    {student.displayName} · {student.admissionNumber}
                  </Caption>
                ))}
                <Button
                  title={`Confirm ${selectedStudents.length} student${selectedStudents.length === 1 ? "" : "s"}`}
                  loading={busy}
                  disabled={selectedStudents.length === 0}
                  onPress={() =>
                    void submitBatch({
                      id: Crypto.randomUUID(),
                      studentIds: selectedStudents.map((s) => s.studentId),
                    })
                  }
                />
                <Button
                  variant="secondary"
                  title="Back to selection"
                  onPress={() => setMode("roster")}
                />
              </Card>
            ) : (
              <>
                <Button title="Scan student ID cards" onPress={() => setMode("scan")} />
                {unmarked.length > 0 ? (
                  <Card>
                    <Body>Quick roster</Body>
                    <Caption>
                      Tap unmarked students to select them, then review before confirming.
                      Already-marked students cannot be selected and are never overwritten.
                    </Caption>
                    <Button
                      variant="secondary"
                      title={`Select all ${unmarked.length} unmarked`}
                      onPress={() => setSelected(selectAllUnmarked(students))}
                    />
                    {selected.size > 0 ? (
                      <>
                        <Button
                          title={`Review ${selected.size} selected`}
                          onPress={() => setMode("review")}
                        />
                        <Button
                          variant="secondary"
                          title="Clear selection"
                          onPress={() => setSelected(new Set())}
                        />
                      </>
                    ) : null}
                  </Card>
                ) : null}
                <Button
                  variant="secondary"
                  title="Open class register to mark"
                  onPress={() => router.push(`/staff/attendance/${armId}`)}
                />
              </>
            )}

            {batchResults ? (
              <Card>
                <Body>Quick-roster results</Body>
                {batchResults.map((result, index) => (
                  <Caption key={`${result.student?.studentId ?? "unknown"}-${index}`}>
                    {describeConfirmResult(result).text}
                  </Caption>
                ))}
              </Card>
            ) : null}

            {students.map((student) => {
              const selectable = writesEnabled && mode === "roster" && student.classroomStatus === null;
              const isSelected = selected.has(student.studentId);
              return (
                <ListRow
                  key={student.studentId}
                  icon={
                    isSelected
                      ? "checkbox-outline"
                      : student.classroomStatus
                        ? "checkmark-circle-outline"
                        : "ellipse-outline"
                  }
                  title={student.displayName}
                  subtitle={`${classroomLine(student)}\n${gateLine(student)}`}
                  meta={student.admissionNumber}
                  onPress={
                    selectable
                      ? () => setSelected((current) => toggleSelection(current, student.studentId))
                      : undefined
                  }
                />
              );
            })}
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
  cameraWrap: {
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: radii.lg,
    overflow: "hidden",
    gap: spacing.sm,
    paddingBottom: spacing.sm,
  },
  camera: { height: 320 },
  cameraHint: { textAlign: "center" },
});
