import { useMemo, useState } from "react";
import { RefreshControl, ScrollView, StyleSheet } from "react-native";
import { Redirect, Stack } from "expo-router";
import { useQuery } from "@tanstack/react-query";

import { ChoiceChips } from "../../../src/components/form";
import { EmptyState, ListRow, ScreenHeader, Skeleton, StatRow } from "../../../src/components/layout";
import { LoadError } from "../../../src/components/load-error";
import { Button, Caption, Notice, Screen } from "../../../src/components/ui";
import { useSession } from "../../../src/lib/auth/session";
import {
  listPresenceDays,
  type PresenceDay,
  type PresenceHolderKind,
} from "../../../src/lib/smart-attendance/api";
import { spacing } from "../../../src/theme/tokens";

// Today at the gate — a bounded, honest overview.
//
// Rows may arrive holderId-only; the screen renders what the server sent
// and invents nothing (no names, no assumed hours, no absent statuses —
// gate silence has no attendance meaning). Counts describe the loaded
// page and say so when more rows exist.

const PAGE = 50;

type KindFilter = "ALL" | PresenceHolderKind;

/** School days are Africa/Lagos calendar days, wherever the phone is. */
function lagosToday(): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Africa/Lagos",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date());
}

function timeOf(iso?: string | null): string | null {
  if (!iso) return null;
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return null;
  return date.toLocaleTimeString("en-NG", {
    timeZone: "Africa/Lagos",
    hour: "numeric",
    minute: "2-digit",
  });
}

function rowSubtitle(row: PresenceDay): string {
  const parts: string[] = [];
  if (row.holderKind) parts.push(row.holderKind === "STAFF" ? "Staff" : "Student");
  const arrived = timeOf(row.firstArrival ?? row.openSince);
  const left = timeOf(row.lastDeparture);
  if (arrived) parts.push(`In ${arrived}`);
  if (left) parts.push(`Out ${left}`);
  else if (arrived) parts.push("Still in");
  if (row.lateMinutes != null && row.lateMinutes > 0) parts.push(`${row.lateMinutes} min late`);
  if (row.completedMinutes != null && row.completedMinutes > 0) {
    parts.push(`${Math.floor(row.completedMinutes / 60)}h ${row.completedMinutes % 60}m completed`);
  }
  if (row.missingCheckout) parts.push("Missing check-out");
  if (row.reviewRequired) parts.push("Needs review");
  return parts.length > 0 ? parts.join(" · ") : "Recorded at the gate today";
}

export default function SmartAttendanceTodayScreen() {
  const { status, principal, staff } = useSession();
  const authed = status === "authenticated" && principal === "staff" && staff != null;
  const tenantId = staff?.school.id ?? "";
  const operatorId = staff?.user.id ?? "";
  const day = lagosToday();
  const [kind, setKind] = useState<KindFilter>("ALL");
  const [offset, setOffset] = useState(0);
  const [extraRows, setExtraRows] = useState<PresenceDay[]>([]);
  const [loadingMore, setLoadingMore] = useState(false);

  const query = useQuery({
    queryKey: ["staff", tenantId, operatorId, "smart-attendance", "days", day, kind],
    queryFn: () =>
      listPresenceDays({ day, kind: kind === "ALL" ? undefined : kind, limit: PAGE, offset: 0 }),
    enabled: authed,
  });

  const rows = useMemo(() => [...(query.data?.data ?? []), ...extraRows], [query.data, extraRows]);
  const hasMore = query.data?.hasMore ?? false;

  const counts = useMemo(
    () => ({
      arrived: rows.filter((r) => r.firstArrival || r.openSince).length,
      stillIn: rows.filter((r) => (r.firstArrival || r.openSince) && !r.lastDeparture).length,
      late: rows.filter((r) => (r.lateMinutes ?? 0) > 0).length,
      exceptions: rows.filter((r) => r.missingCheckout || r.reviewRequired).length,
    }),
    [rows],
  );

  async function loadMore() {
    setLoadingMore(true);
    try {
      const nextOffset = offset + PAGE;
      const page = await listPresenceDays({
        day,
        kind: kind === "ALL" ? undefined : kind,
        limit: PAGE,
        offset: nextOffset,
      });
      setOffset(nextOffset);
      setExtraRows((prev) => [...prev, ...page.data]);
    } finally {
      setLoadingMore(false);
    }
  }

  if (status === "locked") return <Redirect href="/unlock" />;
  if (!authed) return <Redirect href="/login" />;

  return (
    <Screen>
      <Stack.Screen options={{ headerShown: true, headerTitle: "" }} />
      <ScrollView
        contentContainerStyle={styles.content}
        refreshControl={
          <RefreshControl
            refreshing={query.isRefetching}
            onRefresh={() => {
              setOffset(0);
              setExtraRows([]);
              void query.refetch();
            }}
          />
        }
      >
        <ScreenHeader title="Today at the gate" subtitle={day} />
        <ChoiceChips
          options={[
            { value: "ALL" as const, label: "Everyone" },
            { value: "STUDENT" as const, label: "Students" },
            { value: "STAFF" as const, label: "Staff" },
          ]}
          value={kind}
          onChange={(value) => {
            setKind(value);
            setOffset(0);
            setExtraRows([]);
          }}
        />

        {query.isLoading ? (
          <Skeleton lines={5} />
        ) : query.isError ? (
          <LoadError error={query.error} what="today's gate record" onRetry={() => void query.refetch()} />
        ) : rows.length === 0 ? (
          <EmptyState
            icon="scan-outline"
            title="Nobody recorded yet today"
            body="Gate check-ins appear here as operators scan cards. No record here does not mean someone is absent — class registers stay separate."
          />
        ) : (
          <>
            <StatRow icon="log-in-outline" label="Arrived (loaded rows)" value={String(counts.arrived)} />
            <StatRow icon="people-outline" label="Still in" value={String(counts.stillIn)} />
            <StatRow icon="time-outline" label="Late arrivals" value={String(counts.late)} tone={counts.late > 0 ? "warning" : "default"} />
            <StatRow
              icon="alert-circle-outline"
              label="Exceptions to review"
              value={String(counts.exceptions)}
              tone={counts.exceptions > 0 ? "warning" : "default"}
            />
            {hasMore ? (
              <Notice tone="warning">
                Counts cover the rows loaded so far. Load more for the full day.
              </Notice>
            ) : null}
            {rows.map((row, index) => (
              <ListRow
                key={`${row.holderId}-${index}`}
                icon={row.missingCheckout || row.reviewRequired ? "alert-circle-outline" : "checkmark-circle-outline"}
                title={row.displayName ?? `Holder ${row.holderId.slice(0, 8)}`}
                subtitle={rowSubtitle(row)}
              />
            ))}
            {hasMore ? (
              <Button variant="secondary" title="Load more" loading={loadingMore} onPress={() => void loadMore()} />
            ) : null}
            <Caption>
              Gate records show observed presence only. They do not mark class registers, infer absence, or
              calculate pay.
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
