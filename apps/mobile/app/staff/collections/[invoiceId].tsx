import { useState } from "react";
import { Alert, Linking, ScrollView, Share, StyleSheet } from "react-native";
import { Redirect, Stack, useLocalSearchParams, useRouter } from "expo-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  buildNoRecipientWhatsAppUrl,
  formatKobo,
  type PublicPaymentLinkCreatedDto,
} from "@school-kit/types";

import { describeLoadError } from "../../../src/lib/api/load-error";
import { staffDebtors } from "../../../src/lib/api/staff-finance";
import {
  staffArchiveLegacyPaymentRequest,
  staffCreatePublicPaymentLink,
  staffLegacyPaymentRequest,
  staffListPublicPaymentLinks,
  staffRevokePublicPaymentLink,
  staffSendReminders,
} from "../../../src/lib/api/staff-money";
import { ApiError, ApiNetworkError } from "../../../src/lib/api/client";
import { queryKeys } from "../../../src/lib/query/keys";
import { useSession } from "../../../src/lib/auth/session";
import { moneyAbilities } from "../../../src/lib/staff/money";
import {
  createdSchoolKitPayUrl,
  publicPaymentLinkListRow,
  publicPaymentLinkShareMessage,
} from "../../../src/lib/staff/payment-links";
import { spacing } from "../../../src/theme/tokens";
import {
  Body,
  Button,
  Caption,
  Card,
  CenteredMessage,
  Notice,
  Screen,
} from "../../../src/components/ui";
import { ScreenHeader, SectionHeader, Skeleton, StatRow } from "../../../src/components/layout";

// One family's unpaid invoice, and the things a bursar does about it from
// the phone: record money received, remind the family, and share a
// SchoolKit payment link.
//
// Checkout 2.0: the shared link is a canonical public link created on
// demand. Its token URL is returned once and kept in screen state only —
// never in the query cache — so it can be shared now and never recovered
// later. The list below is metadata (status/expiry/target) with revoke by
// explicit id. A lost URL means creating a new link. The legacy provider
// request is shown only as legacy status with archival; its URL is never
// shared from here.
//
// Every figure on this screen is the server's. The phone adds nothing up.

function describeFailure(error: unknown, what: string): string {
  if (error instanceof ApiNetworkError) {
    return `Your phone couldn't reach the server, so the ${what} was not sent. Try again when you have signal.`;
  }
  if (error instanceof ApiError) return error.message || `The ${what} could not be sent.`;
  return `The ${what} could not be sent.`;
}

function expiryLabel(value: string): string {
  return new Date(value).toLocaleDateString("en-NG", {
    dateStyle: "medium",
    timeZone: "Africa/Lagos",
  });
}

export default function DebtorScreen() {
  const router = useRouter();
  const queryClient = useQueryClient();
  const { invoiceId, termId } = useLocalSearchParams<{ invoiceId: string; termId: string }>();
  const { status, principal, staff } = useSession();
  const authed = status === "authenticated" && principal === "staff";
  const schoolId = staff?.school.id ?? "";
  const userId = staff?.user.id ?? "";
  const abilities = moneyAbilities(staff?.roles, staff?.permissions ?? []);
  const ready = authed && schoolId !== "" && !!termId && !!invoiceId;

  const debtors = useQuery({
    queryKey: queryKeys.staffDebtors(schoolId, userId, termId ?? ""),
    queryFn: () => staffDebtors(termId as string),
    enabled: ready,
    staleTime: 30_000,
  });
  const row = debtors.data?.find((d) => d.invoiceId === invoiceId) ?? null;

  const linksKey = queryKeys.staffPublicPaymentLinks(schoolId, userId, invoiceId ?? "");
  const links = useQuery({
    queryKey: linksKey,
    queryFn: () => staffListPublicPaymentLinks(invoiceId as string),
    enabled: ready && abilities.paymentLink,
    staleTime: 15_000,
    retry: false,
  });
  const legacy = useQuery({
    queryKey: [...linksKey, "legacy"] as const,
    queryFn: () => staffLegacyPaymentRequest(invoiceId as string),
    enabled: ready && abilities.paymentLink,
    staleTime: 15_000,
    retry: false,
  });

  const [notice, setNotice] = useState<string | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  // The one moment a token URL exists on the phone: right after creation,
  // in screen state only.
  const [created, setCreated] = useState<PublicPaymentLinkCreatedDto | null>(null);

  const remind = useMutation({
    mutationFn: () => staffSendReminders(termId as string, [row!.studentId]),
    onMutate: () => {
      setNotice(null);
      setFailure(null);
    },
    onSuccess: (result) =>
      setNotice(
        result.queued > 0
          ? "Reminder queued for the family's main contact. It is sent by the server; queueing is not delivery."
          : "No reminder was queued — the family has no main contact the school can reach, no message channel is switched on, or a reminder was already queued in the last 15 minutes.",
      ),
    onError: (error) => setFailure(describeFailure(error, "reminder")),
  });

  const createLink = useMutation({
    mutationFn: () => staffCreatePublicPaymentLink(invoiceId as string),
    onMutate: () => {
      setNotice(null);
      setFailure(null);
    },
    onSuccess: (issued) => {
      if (!createdSchoolKitPayUrl(issued)) {
        setFailure("The new link was not a SchoolKit payment link, so it has not been shown for sharing.");
        return;
      }
      setCreated(issued);
      void queryClient.invalidateQueries({ queryKey: linksKey });
    },
    onError: (error) => setFailure(describeFailure(error, "payment link")),
  });

  const revokeLink = useMutation({
    mutationFn: (linkId: string) => staffRevokePublicPaymentLink(linkId),
    onMutate: () => {
      setNotice(null);
      setFailure(null);
    },
    onSuccess: (link) => {
      if (created?.id === link.id) setCreated(null);
      setNotice("SchoolKit payment link revoked. Create a new link if the family still needs one.");
      void queryClient.invalidateQueries({ queryKey: linksKey });
    },
    onError: (error) => setFailure(describeFailure(error, "revoke")),
  });

  const archiveLegacy = useMutation({
    mutationFn: () => staffArchiveLegacyPaymentRequest(invoiceId as string),
    onMutate: () => {
      setNotice(null);
      setFailure(null);
    },
    onSuccess: () => {
      setNotice("Legacy payment request archived.");
      void queryClient.invalidateQueries({ queryKey: [...linksKey, "legacy"] });
    },
    onError: (error) => setFailure(describeFailure(error, "archive")),
  });

  if (status === "locked") return <Redirect href="/unlock" />;
  if (!authed) return <Redirect href="/login" />;

  const header = <Stack.Screen options={{ headerShown: true, headerTitle: "" }} />;

  if (debtors.isPending) {
    return (
      <Screen>
        {header}
        <Skeleton lines={5} />
      </Screen>
    );
  }

  if (!row) {
    return (
      <Screen>
        {header}
        <CenteredMessage>
          <Notice tone="info">
            {debtors.isError
              ? describeLoadError(debtors.error, { what: "this invoice" }).message
              : "This invoice is no longer unpaid — it may have just been settled."}
          </Notice>
          <Button title="Back to the list" variant="secondary" onPress={() => router.back()} />
        </CenteredMessage>
      </Screen>
    );
  }

  const busy =
    remind.isPending || createLink.isPending || revokeLink.isPending || archiveLegacy.isPending;
  const shareMessage = created
    ? publicPaymentLinkShareMessage({
        schoolName: staff?.school.name ?? "Your school",
        studentName: row.studentName,
        created,
      })
    : null;

  function confirmRemind(): void {
    Alert.alert(
      "Send a fee reminder?",
      `${row!.studentName}'s family is reminded of ${formatKobo(row!.balance)} outstanding, through the channels your school has switched on (app notification, email, text). Texts are charged to the school.`,
      [
        { text: "Cancel", style: "cancel" },
        { text: "Send", onPress: () => remind.mutate() },
      ],
    );
  }

  function shareCreatedLink(): void {
    if (!shareMessage) return;
    const whatsapp = buildNoRecipientWhatsAppUrl(shareMessage);
    // wa.me opens WhatsApp when it is installed (the admin picks the chat —
    // there is no recipient in the URL) and a browser page otherwise; if even
    // that fails, the phone's own share sheet.
    Linking.openURL(whatsapp).catch(() => void Share.share({ message: shareMessage }));
  }

  function confirmRevoke(linkId: string): void {
    Alert.alert(
      "Revoke this payment link?",
      "Anyone holding that link will no longer be able to pay through it. You can create a new link afterwards.",
      [
        { text: "Keep link", style: "cancel" },
        { text: "Revoke", style: "destructive", onPress: () => revokeLink.mutate(linkId) },
      ],
    );
  }

  function confirmArchiveLegacy(): void {
    Alert.alert(
      "Archive the legacy payment request?",
      "The provider-hosted request will stop accepting payments and cannot be restored. New sharing uses SchoolKit payment links.",
      [
        { text: "Cancel", style: "cancel" },
        { text: "Archive", style: "destructive", onPress: () => archiveLegacy.mutate() },
      ],
    );
  }

  return (
    <Screen>
      {header}
      <ScrollView contentContainerStyle={styles.content}>
        <ScreenHeader title={row.studentName} subtitle={`${row.classArm} · ${row.admissionNumber}`} />

        <Card style={styles.card}>
          <StatRow icon="wallet-outline" value={formatKobo(row.balance)} label="Outstanding" tone="warning" />
          <StatRow icon="checkmark-done-outline" value={formatKobo(row.totalPaid)} label={`Paid of ${formatKobo(row.totalDue)}`} />
          {row.dueDate ? <StatRow icon="calendar-outline" value={row.dueDate} label="Due" /> : null}
          {row.hasPaymentPlan ? <Caption>On a payment plan.</Caption> : null}
        </Card>

        {notice ? <Notice tone="info">{notice}</Notice> : null}
        {failure ? <Notice tone="danger">{failure}</Notice> : null}

        {abilities.recordPayment ? (
          <Button
            title="Record money received"
            disabled={busy}
            onPress={() =>
              router.push({ pathname: "/staff/collections/pay", params: { invoiceId: row.invoiceId, termId } })
            }
          />
        ) : null}

        {abilities.remind ? (
          <Button title="Send a fee reminder" variant="secondary" loading={remind.isPending} disabled={busy} onPress={confirmRemind} />
        ) : null}

        {abilities.paymentLink ? (
          <>
            <SectionHeader title="SchoolKit payment link" />
            <Card style={styles.card}>
              <Body muted>
                Create a SchoolKit link for this invoice and share it now. The link address is shown
                only when it is created — if it is lost, create a new link.
              </Body>
              {created && shareMessage ? (
                <>
                  <Body>
                    New link ready. It expires {expiryLabel(created.expiresAt)} and cannot be shown
                    again after you leave this screen.
                  </Body>
                  <Button title="Share on WhatsApp" onPress={shareCreatedLink} />
                  <Button
                    title="Share another way"
                    variant="secondary"
                    onPress={() => void Share.share({ message: shareMessage })}
                  />
                  <Button
                    title="Hide link"
                    variant="secondary"
                    onPress={() => {
                      setCreated(null);
                      setNotice("Link hidden. Create a new link if you need another address to share.");
                    }}
                  />
                </>
              ) : null}
              <Button
                title={created ? "Create a new link" : "Create SchoolKit payment link"}
                variant={created ? "secondary" : "primary"}
                loading={createLink.isPending}
                disabled={busy}
                onPress={() => createLink.mutate()}
              />
              {links.isPending ? <Skeleton lines={2} /> : null}
              {links.isError ? <Body muted>We couldn&apos;t load payment links just now.</Body> : null}
              {links.data?.length === 0 ? (
                <Body muted>No SchoolKit payment links have been issued for this invoice.</Body>
              ) : null}
              {links.data?.map((link) => {
                const item = publicPaymentLinkListRow(link);
                return (
                  <Card key={item.id} style={styles.card}>
                    <Body>
                      {item.targetLabel} · {item.statusLabel}
                    </Body>
                    <Caption>Expires {expiryLabel(item.expiresAt)}</Caption>
                    {item.revocable ? (
                      <Button
                        title="Revoke link"
                        variant="secondary"
                        disabled={busy}
                        onPress={() => confirmRevoke(item.id)}
                      />
                    ) : null}
                  </Card>
                );
              })}
            </Card>

            <SectionHeader title="Legacy payment request" />
            <Card style={styles.card}>
              {legacy.isPending ? <Skeleton lines={2} /> : null}
              {legacy.isError ? <Body muted>We couldn&apos;t check the legacy payment request just now.</Body> : null}
              {legacy.data?.state === "LIVE" ? (
                <>
                  <Body muted>
                    A legacy provider-hosted request is still live for this invoice. Create a
                    SchoolKit link above for any new sharing; archive the legacy request when it
                    should stop accepting payments.
                  </Body>
                  <Button
                    title="Archive legacy request"
                    variant="secondary"
                    loading={archiveLegacy.isPending}
                    disabled={busy}
                    onPress={confirmArchiveLegacy}
                  />
                </>
              ) : legacy.data ? (
                <Body muted>No live legacy payment request for this invoice.</Body>
              ) : null}
            </Card>
          </>
        ) : null}
      </ScrollView>
    </Screen>
  );
}

const styles = StyleSheet.create({
  content: { gap: spacing.sm, paddingBottom: spacing.xl },
  card: { gap: spacing.sm },
});
