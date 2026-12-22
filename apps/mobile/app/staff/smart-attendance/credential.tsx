import { useCallback, useEffect, useRef, useState } from "react";
import { ScrollView, StyleSheet, Text, View } from "react-native";
import { Redirect, Stack } from "expo-router";

import { ScreenHeader } from "../../../src/components/layout";
import { QrCode } from "../../../src/components/qr-code";
import { Body, Button, Caption, Card, Notice, Screen } from "../../../src/components/ui";
import { ApiError, ApiNetworkError } from "../../../src/lib/api/client";
import { useSession } from "../../../src/lib/auth/session";
import { requestMobileCredential, type MobileCredential } from "../../../src/lib/smart-attendance/api";
import { useTheme } from "../../../src/theme/theme-provider";
import { fontSizes, fonts, spacing } from "../../../src/theme/tokens";

// My rotating gate QR.
//
// The credential is a 45-second, single-use code bound server-side to this
// staff session and the holder's active physical card. The request takes
// NO body (backend @8913cfb) — there is no physical-card entry here, and
// the response is held in component state ONLY: never persisted, never in
// the query cache, cleared on unmount. Issuing a new one rotates (kills)
// the old, so refresh happens just before expiry, not on a timer that
// could strand a half-scanned code.

const REFRESH_BEFORE_MS = 5_000;

export default function SmartAttendanceCredentialScreen() {
  const { colors } = useTheme();
  const { status, principal, staff } = useSession();
  const authed = status === "authenticated" && principal === "staff" && staff != null;

  const [credential, setCredential] = useState<MobileCredential | null>(null);
  const [secondsLeft, setSecondsLeft] = useState<number | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const inFlightRef = useRef(false);
  const mountedRef = useRef(true);

  const refresh = useCallback(async () => {
    if (inFlightRef.current) return;
    inFlightRef.current = true;
    setLoading(true);
    try {
      const next = await requestMobileCredential();
      if (!mountedRef.current) return;
      setCredential(next);
      setError(null);
    } catch (err) {
      if (!mountedRef.current) return;
      setCredential(null);
      setError(
        err instanceof ApiNetworkError
          ? "No connection — your QR code could not be issued. Your physical card still works at the gate."
          : err instanceof ApiError && err.code === "PRESENCE_DISABLED"
            ? "Phone QR codes are switched off for this school. Use your physical card."
            : err instanceof ApiError
              ? err.message
              : "Your QR code could not be issued. Your physical card still works at the gate.",
      );
    } finally {
      inFlightRef.current = false;
      if (mountedRef.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    if (authed) void refresh();
    return () => {
      mountedRef.current = false;
      // The credential dies with the screen. Nothing to clear from disk —
      // it was never written there.
      setCredential(null);
    };
  }, [authed, refresh]);

  // Countdown + auto-refresh just before the 45-second expiry.
  useEffect(() => {
    if (!credential) {
      setSecondsLeft(null);
      return;
    }
    const expiresAt = Date.parse(credential.expiresAt);
    const tick = () => {
      const remaining = expiresAt - Date.now();
      setSecondsLeft(Math.max(0, Math.ceil(remaining / 1000)));
      if (remaining <= REFRESH_BEFORE_MS) void refresh();
    };
    tick();
    const timer = setInterval(tick, 500);
    return () => clearInterval(timer);
  }, [credential, refresh]);

  if (status === "locked") return <Redirect href="/unlock" />;
  if (!authed) return <Redirect href="/login" />;

  const expired = secondsLeft != null && secondsLeft <= 0;

  return (
    <Screen>
      <Stack.Screen options={{ headerShown: true, headerTitle: "" }} />
      <ScrollView contentContainerStyle={styles.content}>
        <ScreenHeader title="My gate QR" subtitle="Show this to the gate operator" />
        <Card style={styles.card}>
          {error ? (
            <Notice tone="danger">{error}</Notice>
          ) : credential && !expired ? (
            <>
              <View style={styles.qrWrap}>
                <QrCode value={credential.credential} size={260} />
              </View>
              <Text
                style={[styles.countdown, { color: (secondsLeft ?? 99) <= 10 ? colors.warningForeground : colors.foreground }]}
                accessibilityLiveRegion="polite"
              >
                {secondsLeft != null ? `Refreshes in ${secondsLeft}s` : " "}
              </Text>
              <Caption style={styles.centered}>
                This code works once and only for you. It changes every 45 seconds — a screenshot will not work.
                The operator will still check it is you.
              </Caption>
            </>
          ) : (
            <Body muted>{loading ? "Issuing your code…" : "Your code has expired."}</Body>
          )}
          <Button title={credential ? "Get a new code now" : "Get my code"} loading={loading} onPress={() => void refresh()} />
        </Card>
        <Caption>
          No code? Your physical ID card works at every gate. If this screen says phone codes are off or you have no
          active card, the school office can check your card.
        </Caption>
      </ScrollView>
    </Screen>
  );
}

const styles = StyleSheet.create({
  content: { gap: spacing.md, paddingVertical: spacing.md },
  card: { alignItems: "center", gap: spacing.md, padding: spacing.lg },
  qrWrap: { padding: spacing.sm, backgroundColor: "#ffffff", borderRadius: 12 },
  countdown: { fontFamily: fonts.sansSemibold, fontSize: fontSizes.bodyLarge },
  centered: { textAlign: "center" },
});
