import { RefreshControl, ScrollView, StyleSheet, View } from "react-native";
import { Redirect, Stack, useLocalSearchParams, useRouter } from "expo-router";
import { useQuery, useQueryClient } from "@tanstack/react-query";

import { LoadError } from "../../../src/components/load-error";
import { ListRow } from "../../../src/components/layout";
import { getStudentResult, unlockMyResult } from "../../../src/lib/api/student-portal";
import { queryKeys } from "../../../src/lib/query/keys";
import { useSession } from "../../../src/lib/auth/session";
import { spacing } from "../../../src/theme/tokens";
import { Body, Caption, Card, CenteredMessage, Heading, Label, Screen } from "../../../src/components/ui";
import { useTheme } from "../../../src/theme/theme-provider";
import { FreshnessLabel } from "../../../src/components/freshness-label";
import { PrincipalRemark, ResultStanding, ResultDevelopment } from "../../../src/components/result-extras";
import { ResultPinUnlock, isResultLocked } from "../../../src/components/result-pin-unlock";
import { positionLabel, subjectYearLine } from "../../../src/lib/results/result-extras";

// A student's own report card for one term. Mirrors the guardian screen at
// app/students/[id]/results/[termId], minus the student id — the term id is
// the only parameter, and the session decides whose card it is.

/** 7350 → "73.50%". Mirrors the web formatter; hundredths never become floats. */
function formatAverage(hundredths: number | null): string {
  if (hundredths === null) return "—";
  const whole = Math.trunc(hundredths / 100);
  const frac = Math.abs(hundredths % 100).toString().padStart(2, "0");
  return `${whole}.${frac}%`;
}

const ONE_DAY_MS = 1000 * 60 * 60 * 24;

export default function MyResultDetailScreen() {
  const { termId } = useLocalSearchParams<{ termId: string }>();
  const { status, principal } = useSession();
  const { colors } = useTheme();
  const router = useRouter();
  const term = typeof termId === "string" ? termId : "";

  const queryClient = useQueryClient();
  const resultQuery = useQuery({
    queryKey: queryKeys.myResult(term),
    queryFn: () => getStudentResult(term),
    enabled:
      term.length > 0 && status === "authenticated" && principal === "student",
    staleTime: ONE_DAY_MS,
  });

  if (status === "locked") return <Redirect href="/unlock" />;
  if (status === "guest") return <Redirect href="/login" />;
  if (status === "authenticated" && principal !== "student") {
    return <Redirect href="/students" />;
  }

  const result = resultQuery.data ?? null;

  return (
    <Screen>
      <Stack.Screen
        options={{ headerShown: true, title: result?.termName ?? "Results" }}
      />
      <ScrollView
        contentContainerStyle={styles.content}
        refreshControl={
          <RefreshControl refreshing={resultQuery.isRefetching} onRefresh={() => void resultQuery.refetch()} tintColor={colors.primary} />
        }
      >
        {resultQuery.isPending && (
          <CenteredMessage>
            <Body muted>Loading…</Body>
          </CenteredMessage>
        )}

        {/* Phase 8c / CP6b: released behind result PINs and not yet
            unlocked. Unlocking puts the card straight into the cache and
            refreshes the list, whose row still says "PIN required". */}
        {resultQuery.isError && !result && isResultLocked(resultQuery.error) && (
          <ResultPinUnlock
            unlock={(pin) => unlockMyResult(term, pin)}
            onUnlocked={(unlocked) => {
              queryClient.setQueryData(queryKeys.myResult(term), unlocked);
              void queryClient.invalidateQueries({ queryKey: queryKeys.myResults, exact: true });
            }}
          />
        )}

        {resultQuery.isError && !result && !isResultLocked(resultQuery.error) && (
          <CenteredMessage>
            <LoadError error={resultQuery.error} what="this report card" notFound="This report card isn't available. It may not have been released yet." onRetry={() => void resultQuery.refetch()} />
          </CenteredMessage>
        )}

        {result && (
          <>
            <FreshnessLabel updatedAt={resultQuery.dataUpdatedAt} />

            <Card>
              <Heading>
                {result.student.firstName} {result.student.lastName}
              </Heading>
              <Body muted>
                {result.termName} · {result.academicYearLabel} ·{" "}
                {result.classArmName}
              </Body>
            </Card>

            <Card>
              <View style={styles.summary}>
                <View style={styles.metric}>
                  <Label>Average</Label>
                  <Body>{formatAverage(result.overallAverage)}</Body>
                </View>
                <View style={styles.metric}>
                  <Label>Total</Label>
                  <Body>{result.overallTotal ?? "—"}</Body>
                </View>
                <View style={styles.metric}>
                  <Label>Subjects</Label>
                  <Body>{result.subjectsCount ?? "—"}</Body>
                </View>
                {/* Only when the school shows position to families (CP6a);
                    otherwise no metric at all, never a dash. */}
                {positionLabel(result.overallPosition) ? (
                  <View style={styles.metric}>
                    <Label>Position</Label>
                    <Body>{positionLabel(result.overallPosition)}</Body>
                  </View>
                ) : null}
              </View>
            </Card>

            <ResultStanding result={result} />

            <Card>
              <Heading>Subjects</Heading>
              {result.subjects.length === 0 ? (
                <Body muted>No subject scores were recorded for this term. If you sat exams this term, tell your class teacher this page is empty.</Body>
              ) : (
                result.subjects.map((s) => (
                  <View key={s.subjectId} style={styles.subjectRow}>
                    <View style={styles.subjectName}>
                      <Body>{s.subjectName}</Body>
                      {s.remark ? <Body muted>{s.remark}</Body> : null}
                      {subjectYearLine(s) ? <Caption>{subjectYearLine(s)}</Caption> : null}
                    </View>
                    <View style={styles.subjectScore}>
                      <Body>{s.totalScore}</Body>
                      {s.letterGrade ? <Label>{s.letterGrade}</Label> : null}
                      {positionLabel(s.subjectPosition) ? <Label>{positionLabel(s.subjectPosition)}</Label> : null}
                    </View>
                  </View>
                ))
              )}
            </Card>

            {result.formTeacherComment ? (
              <Card>
                <Heading>Form teacher&apos;s comment</Heading>
                <Body>{result.formTeacherComment}</Body>
              </Card>
            ) : null}

            <ResultDevelopment result={result} />
            <PrincipalRemark result={result} />
          </>
        )}
        <ListRow
          icon="help-circle-outline"
          title="Help"
          subtitle="Talk to someone, or call the school"
          onPress={() => router.push("/me/help")}
        />
      </ScrollView>
    </Screen>
  );
}

const styles = StyleSheet.create({
  content: { padding: spacing.md, gap: spacing.md },
  summary: { flexDirection: "row", flexWrap: "wrap", justifyContent: "space-between", gap: spacing.md },
  metric: { alignItems: "flex-start", flexGrow: 1, flexBasis: "28%", minWidth: 0 },
  subjectRow: {
    flexDirection: "row",
    justifyContent: "space-between",
    alignItems: "flex-start",
    paddingVertical: spacing.sm,
    gap: spacing.md,
  },
  subjectName: { flex: 1, minWidth: 0 },
  subjectScore: { alignItems: "flex-end", flexShrink: 0 },
});
