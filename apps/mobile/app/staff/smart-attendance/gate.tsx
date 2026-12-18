import { useCallback, useEffect, useRef, useState } from "react";
import { Pressable, ScrollView, StyleSheet, Text, View } from "react-native";
import { CameraView, useCameraPermissions } from "expo-camera";
import * as Crypto from "expo-crypto";
import * as Haptics from "expo-haptics";
import { Redirect, Stack, useRouter } from "expo-router";
import * as SecureStore from "expo-secure-store";
import { useQuery } from "@tanstack/react-query";

import { ChoiceChips, TextField } from "../../../src/components/form";
import { EmptyState, ScreenHeader, Skeleton } from "../../../src/components/layout";
import { LoadError } from "../../../src/components/load-error";
import { Body, Button, Caption, Card, Notice, Screen } from "../../../src/components/ui";
import { ApiError, ApiNetworkError } from "../../../src/lib/api/client";
import { useSession } from "../../../src/lib/auth/session";
import {
  ackRows,
  listMyStations,
  lookupCredential,
  lookupMobileCredential,
  pageRows,
  requestOfflineGrant,
  submitMobileScan,
  submitScan,
  syncOfflineCaptures,
  type PresenceDirection,
  type PresenceLookupResult,
  type PresenceStation,
} from "../../../src/lib/smart-attendance/api";
import {
  applyAcks,
  applyRetention,
  buildSyncPayload,
  createQueue,
  directionAllowed,
  enqueue,
  grantExpired,
  nextBatch,
  provisionalLabel,
  quarantine,
  quarantineOnScopeMismatch,
  queueStorageKey,
  QueueRefusalError,
  type QueueState,
  type QueueStorage,
} from "../../../src/lib/smart-attendance/offline-queue";
import { useTheme } from "../../../src/theme/theme-provider";
import { fontSizes, fonts, radii, spacing } from "../../../src/theme/tokens";

// Smart Attendance — the gate scanner (native).
//
// Direction is an explicit operator choice and NEVER auto-toggles: the
// server records ALREADY_IN / NO_OPEN_VISIT sequence events rather than
// guessing, and this screen mirrors that honesty. Every scan is two steps —
// lookup, then a large identity confirmation against the physical card —
// because identityConfirmed is an operator attestation, not a formality.
//
// Offline capture exists ONLY under an enrolled device + live 8-hour grant,
// and what it produces is provisional until the server acks it. The copy
// says so everywhere; nothing here may call a queued capture "confirmed".

type CredentialSource = "physical" | "mobile";
type Phase = "scanning" | "confirming" | "submitting";

interface PendingScan {
  credential: string;
  source: CredentialSource;
  /** null in offline mode: no lookup is possible, the operator compares
   *  the name/photo printed on the physical card instead. */
  identity: PresenceLookupResult | null;
  /** Stable across the online attempt and any offline fallback. */
  id: string;
}

// --- secure storage: device enrollment + chunked queue --------------------
// expo-secure-store values are size-limited on some platforms, so the queue
// JSON is chunked. The platform keychain/keystore provides encryption at
// rest; the queue key segregates per tenant/operator/device.

const CHUNK = 1800;

const secureQueueStorage: QueueStorage = {
  async load(key) {
    const meta = await SecureStore.getItemAsync(`${key}_meta`);
    if (!meta) return null;
    const count = Number.parseInt(meta, 10);
    if (!Number.isFinite(count) || count < 1) return null;
    let json = "";
    for (let i = 0; i < count; i += 1) {
      const part = await SecureStore.getItemAsync(`${key}_${i}`);
      if (part == null) return null;
      json += part;
    }
    try {
      return JSON.parse(json) as QueueState;
    } catch {
      return null;
    }
  },
  async save(key, state) {
    const json = JSON.stringify(state);
    const chunks: string[] = [];
    for (let i = 0; i < json.length; i += CHUNK) chunks.push(json.slice(i, i + CHUNK));
    // Chunks first, manifest last: a crash mid-write leaves the old
    // manifest pointing at a mix — load then fails JSON.parse or reads
    // stale-but-whole only if chunk count is unchanged. Acks replay by
    // UUID server-side, so the worst case is a re-sync, never a loss.
    for (let i = 0; i < chunks.length; i += 1) {
      await SecureStore.setItemAsync(`${key}_${i}`, chunks[i] ?? "");
    }
    await SecureStore.setItemAsync(`${key}_meta`, String(chunks.length));
  },
  async clear(key) {
    const meta = await SecureStore.getItemAsync(`${key}_meta`).catch(() => null);
    const count = meta ? Number.parseInt(meta, 10) : 0;
    for (let i = 0; i < (Number.isFinite(count) ? count : 0); i += 1) {
      await SecureStore.deleteItemAsync(`${key}_${i}`).catch(() => undefined);
    }
    await SecureStore.deleteItemAsync(`${key}_meta`).catch(() => undefined);
  },
};

interface DeviceEnrollment {
  deviceId: string;
  deviceKey: string;
}

function deviceKey(tenantId: string, operatorId: string): string {
  return `sk_sa_device_${tenantId}_${operatorId}`;
}

const monoNow = () =>
  typeof performance !== "undefined" && typeof performance.now === "function"
    ? performance.now()
    : Date.now();

export default function SmartAttendanceScannerScreen() {
  const router = useRouter();
  const { colors } = useTheme();
  const { status, principal, staff } = useSession();
  const authed = status === "authenticated" && principal === "staff" && staff != null;
  const tenantId = staff?.school.id ?? "";
  const operatorId = staff?.user.id ?? "";

  const [permission, requestPermission] = useCameraPermissions();
  const [stationId, setStationId] = useState<string | null>(null);
  const [direction, setDirection] = useState<PresenceDirection>("IN");
  const [source, setSource] = useState<CredentialSource>("physical");
  const [offlineMode, setOfflineMode] = useState(false);
  const [phase, setPhase] = useState<Phase>("scanning");
  const [pending, setPending] = useState<PendingScan | null>(null);
  const [manual, setManual] = useState("");
  const [notice, setNotice] = useState<{ tone: "info" | "warning" | "danger"; text: string } | null>(null);
  const [queue, setQueue] = useState<QueueState | null>(null);
  const [enrollment, setEnrollment] = useState<DeviceEnrollment | null>(null);
  const [enrollForm, setEnrollForm] = useState({ deviceId: "", deviceKey: "" });
  const [busy, setBusy] = useState<string | null>(null);
  const lastScanRef = useRef<{ credential: string; at: number } | null>(null);

  const stationsQuery = useQuery({
    queryKey: ["staff", tenantId, operatorId, "smart-attendance", "stations"],
    queryFn: listMyStations,
    enabled: authed,
  });
  const stations = pageRows(stationsQuery.data);
  const station: PresenceStation | undefined =
    stations.find((s) => s.id === stationId) ?? stations[0];

  useEffect(() => {
    if (station && stationId !== station.id) setStationId(station.id);
    if (station && !directionAllowed(station.direction, direction)) {
      setDirection(station.direction === "OUT" ? "OUT" : "IN");
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [station?.id]);

  const persistQueue = useCallback(
    async (next: QueueState | null) => {
      setQueue(next);
      if (!next) return;
      await secureQueueStorage.save(queueStorageKey(next.scope), next);
    },
    [],
  );

  // Restore enrollment + queue, and quarantine on any scope mismatch. This
  // is also the sign-out/tenant/user-change boundary: a queue captured by
  // someone else is never offered to the person now signed in.
  useEffect(() => {
    if (!authed) return;
    let cancelled = false;
    (async () => {
      const raw = await SecureStore.getItemAsync(deviceKey(tenantId, operatorId)).catch(() => null);
      const enrolled: DeviceEnrollment | null = raw ? (JSON.parse(raw) as DeviceEnrollment) : null;
      if (cancelled) return;
      setEnrollment(enrolled);
      if (!enrolled) return;
      const stored = await secureQueueStorage.load(
        queueStorageKey({ tenantId, operatorId, deviceId: enrolled.deviceId }),
      );
      if (cancelled || !stored) return;
      const checked = applyRetention(
        quarantineOnScopeMismatch(stored, { tenantId, operatorId }, Date.now()),
        Date.now(),
      );
      if (checked !== stored) await persistQueue(checked);
      else setQueue(checked);
      if (checked.quarantine) {
        setNotice({
          tone: "warning",
          text: `Offline captures on this device are quarantined: ${checked.quarantine.reason}. They have not been sent and need a supervisor — do not delete the app data.`,
        });
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [authed, tenantId, operatorId, persistQueue]);

  const offlineReady =
    enrollment != null &&
    queue != null &&
    !queue.quarantine &&
    !grantExpired(queue, Date.now()) &&
    queue.scope.stationId === station?.id;

  const feedback = useCallback(async (ok: boolean) => {
    await Haptics.notificationAsync(
      ok ? Haptics.NotificationFeedbackType.Success : Haptics.NotificationFeedbackType.Error,
    ).catch(() => undefined);
  }, []);

  const beginScan = useCallback(
    async (credential: string) => {
      const trimmed = credential.trim();
      if (!trimmed || !station || phase !== "scanning") return;
      const now = Date.now();
      if (lastScanRef.current?.credential === trimmed && now - lastScanRef.current.at < 4000) return;
      lastScanRef.current = { credential: trimmed, at: now };
      setNotice(null);

      if (offlineMode) {
        if (!offlineReady) {
          setNotice({
            tone: "warning",
            text: "Offline capture needs an enrolled device and a live grant for this station. Nothing was recorded.",
          });
          await feedback(false);
          return;
        }
        // Physical cards only offline — a 45-second mobile credential
        // cannot be revalidated later.
        setPending({ credential: trimmed, source: "physical", identity: null, id: Crypto.randomUUID() });
        setPhase("confirming");
        return;
      }

      setPhase("submitting");
      try {
        const identity =
          source === "mobile"
            ? await lookupMobileCredential(station.id, trimmed)
            : await lookupCredential(station.id, trimmed);
        setPending({ credential: trimmed, source, identity, id: Crypto.randomUUID() });
        setPhase("confirming");
      } catch (error) {
        setPhase("scanning");
        await feedback(false);
        setNotice({ tone: "danger", text: describeScanError(error, "That card could not be read.") });
      }
    },
    [station, phase, offlineMode, offlineReady, source, feedback],
  );

  const confirmScan = useCallback(async () => {
    if (!pending || !station) return;
    setPhase("submitting");
    try {
      if (offlineMode) {
        if (!queue) throw new Error("No offline grant");
        const result = enqueue(
          queue,
          { id: pending.id, direction, credential: pending.credential },
          monoNow(),
          Date.now(),
        );
        await persistQueue(result.state);
        await feedback(true);
        setNotice({
          tone: "warning",
          text: result.duplicate
            ? "That capture is already queued. It is provisional until the server confirms it."
            : `Queued offline (${direction}). This is provisional — attendance is only confirmed when the server accepts it on sync.`,
        });
      } else {
        const input = {
          stationId: station.id,
          id: pending.id,
          direction,
          credential: pending.credential,
          identityConfirmed: true as const,
        };
        const result = pending.source === "mobile" ? await submitMobileScan(input) : await submitScan(input);
        const outcome = result.event.outcome;
        await feedback(outcome !== "ALREADY_IN" && outcome !== "NO_OPEN_VISIT");
        setNotice({
          tone: outcome === "ALREADY_IN" || outcome === "NO_OPEN_VISIT" ? "warning" : "info",
          text:
            outcome === "ALREADY_IN"
              ? `${pending.identity?.displayName ?? "This person"} is already marked in. The extra scan was recorded for review — direction was not changed.`
              : outcome === "NO_OPEN_VISIT"
                ? `${pending.identity?.displayName ?? "This person"} has no open check-in, so this check-out needs review. It was recorded as-is.`
                : `${direction === "IN" ? "Checked in" : "Checked out"}: ${pending.identity?.displayName ?? "recorded"}${result.replayed ? " (already recorded — duplicate scan)" : ""}.`,
        });
      }
      setPending(null);
      setManual("");
      setPhase("scanning");
    } catch (error) {
      setPhase("confirming");
      await feedback(false);
      if (error instanceof QueueRefusalError) {
        await persistQueue(error.state);
        setNotice({
          tone: "danger",
          text:
            error.refusal === "ANCHOR_RESET"
              ? "This device appears to have restarted, so offline timing can no longer be trusted. The queue is quarantined for a supervisor."
              : error.refusal === "GRANT_EXPIRED"
                ? "The offline grant has expired. Reconnect and request a new grant before capturing more."
                : "Offline capture is not available right now. Nothing was recorded.",
        });
        return;
      }
      if (error instanceof ApiNetworkError && offlineReady && pending.source === "physical") {
        setNotice({
          tone: "warning",
          text: "No connection. Switch on offline mode and confirm again to queue this capture as provisional.",
        });
        return;
      }
      if (error instanceof ApiError && error.status === 401) {
        if (queue) await persistQueue(quarantine(queue, "Session expired with captures queued", Date.now()));
        setNotice({
          tone: "danger",
          text: "Your session has expired. Sign in again as the same operator — queued captures stay quarantined until then and are never given to another user.",
        });
        return;
      }
      setNotice({ tone: "danger", text: describeScanError(error, "That scan was not recorded.") });
    }
  }, [pending, station, offlineMode, queue, direction, offlineReady, persistQueue, feedback]);

  const enrollDevice = useCallback(async () => {
    const deviceId = enrollForm.deviceId.trim();
    const key = enrollForm.deviceKey.trim();
    if (!deviceId || !key) return;
    const enrolled = { deviceId, deviceKey: key };
    await SecureStore.setItemAsync(deviceKey(tenantId, operatorId), JSON.stringify(enrolled));
    setEnrollment(enrolled);
    setEnrollForm({ deviceId: "", deviceKey: "" });
    setNotice({ tone: "info", text: "Device enrolled on this phone. Request an offline grant before you lose signal." });
  }, [enrollForm, tenantId, operatorId]);

  const requestGrant = useCallback(async () => {
    if (!enrollment || !station) return;
    if (queue && queue.items.length > 0 && grantExpired(queue, Date.now())) {
      setNotice({
        tone: "warning",
        text: "Captures from the previous grant are still queued. Sync them first — a new grant will not absorb them.",
      });
      return;
    }
    setBusy("grant");
    try {
      const grant = await requestOfflineGrant(enrollment.deviceId, enrollment.deviceKey);
      const next = createQueue({
        scope: { tenantId, operatorId, deviceId: enrollment.deviceId, stationId: grant.stationId },
        grant,
        monoNowMs: monoNow(),
        wallNowMs: Date.now(),
      });
      // Carry forward ack history only; pending items under another grant
      // were refused above.
      await persistQueue(queue ? { ...next, acks: queue.acks } : next);
      setNotice({
        tone: "info",
        text: `Offline grant active until ${new Date(grant.expiresAt).toLocaleTimeString()}. Captures stay provisional until synced and accepted.`,
      });
    } catch (error) {
      setNotice({ tone: "danger", text: describeScanError(error, "The offline grant was refused.") });
    } finally {
      setBusy(null);
    }
  }, [enrollment, station, queue, tenantId, operatorId, persistQueue]);

  const syncQueue = useCallback(async () => {
    if (!enrollment || !queue || queue.quarantine) return;
    setBusy("sync");
    let state = quarantineOnScopeMismatch(queue, { tenantId, operatorId }, Date.now());
    const counts = { ACCEPTED: 0, REVIEW: 0, REJECTED: 0, RETRY: 0 };
    try {
      for (;;) {
        const batch = nextBatch(state);
        if (batch.length === 0) break;
        const result = await syncOfflineCaptures({
          deviceId: enrollment.deviceId,
          deviceKey: enrollment.deviceKey,
          grantId: state.grant.id,
          events: buildSyncPayload(state, batch),
        });
        const applied = applyAcks(state, ackRows(result), Date.now());
        state = applied.state;
        // Persist after EVERY batch: ack records land before the next
        // batch is sent, so a crash replays at most one batch by UUID.
        await persistQueue(state);
        for (const ack of applied.retired) counts[ack.status] += 1;
        counts.RETRY += applied.retainedForRetry.length;
        if (applied.retired.length === 0) break; // all RETRY / no progress
      }
      await feedback(counts.REJECTED === 0);
      setNotice({
        tone: counts.REVIEW + counts.REJECTED + counts.RETRY > 0 ? "warning" : "info",
        text: `Sync finished: ${counts.ACCEPTED} accepted, ${counts.REVIEW} sent for review, ${counts.REJECTED} rejected, ${counts.RETRY} to retry. Reviewed and rejected captures have a server record; retries stay queued here.`,
      });
    } catch (error) {
      await persistQueue(state);
      setNotice({
        tone: "danger",
        text:
          error instanceof ApiNetworkError
            ? "Still no connection. Queued captures remain provisional on this device."
            : describeScanError(error, "Sync did not finish. Queued captures are unchanged."),
      });
    } finally {
      setBusy(null);
    }
  }, [enrollment, queue, tenantId, operatorId, persistQueue, feedback]);

  if (status === "locked") return <Redirect href="/unlock" />;
  if (!authed) return <Redirect href="/login" />;

  const pendingCount = queue?.items.length ?? 0;

  return (
    <Screen>
      <Stack.Screen options={{ headerShown: true, headerTitle: "" }} />
      <ScrollView contentContainerStyle={styles.content}>
        <ScreenHeader title="Gate scanner" subtitle="Smart Attendance — check people in and out" />
        <View style={styles.linkRow}>
          <Button variant="secondary" title="My QR code" onPress={() => router.push("/staff/smart-attendance/credential")} />
          <Button variant="secondary" title="Today" onPress={() => router.push("/staff/smart-attendance/today")} />
        </View>

        {stationsQuery.isLoading ? (
          <Skeleton lines={3} />
        ) : stationsQuery.isError ? (
          <LoadError error={stationsQuery.error} what="your stations" onRetry={() => void stationsQuery.refetch()} />
        ) : stations.length === 0 ? (
          <EmptyState
            icon="scan-outline"
            title="No station assigned to you"
            body="An owner or admin assigns gate stations to operators. Once you are assigned, your station appears here."
          />
        ) : (
          <>
            <ChoiceChips
              label="Station"
              options={stations.map((s) => ({ value: s.id, label: s.name }))}
              value={station?.id ?? null}
              onChange={setStationId}
            />
            <View style={styles.directionRow} accessibilityRole="radiogroup" aria-label="Direction">
              {(["IN", "OUT"] as const).map((value) => {
                const allowed = station ? directionAllowed(station.direction, value) : false;
                const active = direction === value;
                return (
                  <Pressable
                    key={value}
                    disabled={!allowed}
                    accessibilityRole="radio"
                    accessibilityState={{ selected: active, disabled: !allowed }}
                    onPress={() => setDirection(value)}
                    style={[
                      styles.directionButton,
                      {
                        backgroundColor: active ? colors.primary : colors.card,
                        borderColor: active ? colors.primary : colors.border,
                        opacity: allowed ? 1 : 0.4,
                      },
                    ]}
                  >
                    <Text style={[styles.directionText, { color: active ? colors.primaryForeground : colors.primary }]}>
                      {value === "IN" ? "Check IN" : "Check OUT"}
                    </Text>
                  </Pressable>
                );
              })}
            </View>
            <Caption>Direction never switches by itself. Check it before every scan.</Caption>

            {!offlineMode ? (
              <ChoiceChips
                label="Credential"
                options={[
                  { value: "physical" as const, label: "Physical card" },
                  { value: "mobile" as const, label: "Phone QR" },
                ]}
                value={source}
                onChange={setSource}
              />
            ) : null}

            {notice ? <Notice tone={notice.tone}>{notice.text}</Notice> : null}

            {(phase === "confirming" || phase === "submitting") && pending ? (
              <Card style={styles.confirmCard}>
                <Caption>{offlineMode ? "Offline capture — provisional" : "Confirm this is the person in front of you"}</Caption>
                <Text style={[styles.confirmName, { color: colors.foreground }]}>
                  {pending.identity?.displayName ?? "Check the card"}
                </Text>
                <Body muted>
                  {pending.identity
                    ? `${pending.identity.holderKind === "STAFF" ? "Staff" : "Student"} · ${direction === "IN" ? "Checking IN" : "Checking OUT"} at ${station?.name ?? "this station"}`
                    : `Compare the name and photo printed on the physical card, then confirm ${direction}. This capture is provisional until the server accepts it.`}
                </Body>
                <Button
                  title={offlineMode ? `Queue provisional ${direction}` : `Confirm ${direction}`}
                  loading={phase === "submitting"}
                  onPress={() => void confirmScan()}
                />
                <Button
                  variant="secondary"
                  title="Not this person — cancel"
                  onPress={() => {
                    setPending(null);
                    setPhase("scanning");
                  }}
                />
              </Card>
            ) : permission?.granted ? (
              <View style={[styles.cameraWrap, { borderColor: colors.border }]}>
                <CameraView
                  style={styles.camera}
                  facing="back"
                  barcodeScannerSettings={{ barcodeTypes: ["qr"] }}
                  onBarcodeScanned={({ data }) => void beginScan(data)}
                />
                <Caption style={styles.cameraHint}>
                  {phase === "submitting" ? "Reading…" : `Point at the ${source === "mobile" && !offlineMode ? "phone QR" : "card QR"} — ${direction}`}
                </Caption>
              </View>
            ) : (
              <Card>
                <Body>Camera access is off, so scanning is unavailable.</Body>
                <Caption>
                  {permission?.canAskAgain === false
                    ? "Allow camera access for School Kit in your phone settings, or type the card code below."
                    : "Allow camera access to scan cards, or type the card code below."}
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
              disabled={!manual.trim() || phase !== "scanning"}
              onPress={() => void beginScan(manual)}
            />

            <Card>
              <Body>Offline capture</Body>
              {queue?.quarantine ? (
                <Notice tone="warning">
                  {`Quarantined: ${queue.quarantine.reason}. ${pendingCount} capture(s) are held on this device for a supervisor and will not sync from another account.`}
                </Notice>
              ) : !enrollment ? (
                <>
                  <Caption>
                    Offline mode is only for devices an admin has enrolled for this station. Enter the device ID and
                    key they issued — the key is stored in this phone&apos;s secure storage.
                  </Caption>
                  <TextField
                    label="Device ID"
                    value={enrollForm.deviceId}
                    onChangeText={(deviceId) => setEnrollForm((f) => ({ ...f, deviceId }))}
                    autoCapitalize="none"
                  />
                  <TextField
                    label="Device key"
                    value={enrollForm.deviceKey}
                    onChangeText={(deviceKeyValue) => setEnrollForm((f) => ({ ...f, deviceKey: deviceKeyValue }))}
                    autoCapitalize="none"
                    secureTextEntry
                  />
                  <Button
                    variant="secondary"
                    title="Enrol this device"
                    disabled={!enrollForm.deviceId.trim() || !enrollForm.deviceKey.trim()}
                    onPress={() => void enrollDevice()}
                  />
                </>
              ) : (
                <>
                  <Caption>
                    {queue && !grantExpired(queue, Date.now())
                      ? `Grant active until ${new Date(queue.grant.expiresAt).toLocaleTimeString()} · ${pendingCount} provisional capture(s) queued.`
                      : `No live grant · ${pendingCount} provisional capture(s) queued.`}
                  </Caption>
                  {queue && queue.items[0] ? (
                    <Caption>{provisionalLabel(queue.items[0])}</Caption>
                  ) : null}
                  <ChoiceChips
                    label="Mode"
                    options={[
                      { value: "online", label: "Online" },
                      { value: "offline", label: "Offline (provisional)" },
                    ]}
                    value={offlineMode ? "offline" : "online"}
                    onChange={(value) => setOfflineMode(value === "offline")}
                  />
                  {!offlineReady && offlineMode ? (
                    <Notice tone="warning">
                      Offline capture is not ready: it needs a live grant for this station on this enrolled device.
                    </Notice>
                  ) : null}
                  <Button
                    variant="secondary"
                    title="Request 8-hour offline grant"
                    loading={busy === "grant"}
                    onPress={() => void requestGrant()}
                  />
                  <Button
                    title={pendingCount > 0 ? `Sync ${pendingCount} queued capture(s)` : "Sync queued captures"}
                    disabled={pendingCount === 0 || queue?.quarantine != null}
                    loading={busy === "sync"}
                    onPress={() => void syncQueue()}
                  />
                </>
              )}
            </Card>
          </>
        )}
      </ScrollView>
    </Screen>
  );
}

function describeScanError(error: unknown, fallback: string): string {
  if (error instanceof ApiNetworkError) return "No connection — nothing was recorded. Check signal and try again.";
  if (error instanceof ApiError) {
    switch (error.code) {
      case "PRESENCE_CARD_INVALID":
        return "That card is not valid for this school. Nothing was recorded.";
      case "PRESENCE_DISABLED":
        return "Smart Attendance is switched off for this school.";
      case "PRESENCE_STATION_UNAVAILABLE":
        return "This station is not available to you any more. Ask an admin to check the assignment.";
      case "PRESENCE_DIRECTION":
        return "That direction is not allowed at this station.";
      case "PRESENCE_IDEMPOTENCY_CONFLICT":
        return "That scan was already submitted with different details. Scan the card again.";
      default:
        return error.message || fallback;
    }
  }
  return fallback;
}

const styles = StyleSheet.create({
  content: { gap: spacing.md, paddingVertical: spacing.md },
  linkRow: { flexDirection: "row", gap: spacing.sm },
  directionRow: { flexDirection: "row", gap: spacing.sm },
  directionButton: {
    flex: 1,
    minHeight: 64,
    borderWidth: 1,
    borderRadius: radii.lg,
    alignItems: "center",
    justifyContent: "center",
  },
  directionText: { fontFamily: fonts.sansSemibold, fontSize: fontSizes.bodyLarge },
  cameraWrap: { borderWidth: 1, borderRadius: radii.lg, overflow: "hidden", gap: spacing.xs },
  camera: { height: 320 },
  cameraHint: { textAlign: "center", paddingBottom: spacing.sm },
  confirmCard: { gap: spacing.sm, padding: spacing.lg },
  confirmName: { fontFamily: fonts.sansSemibold, fontSize: fontSizes.display, lineHeight: 38 },
});
