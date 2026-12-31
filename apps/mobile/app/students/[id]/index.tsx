import { useCallback, useRef, useState } from "react";
import { ScrollView, StyleSheet, View } from "react-native";
import * as Clipboard from "expo-clipboard";
import { Redirect, Stack, useFocusEffect, useLocalSearchParams, useRouter } from "expo-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { formatKobo, ONLINE_PAYMENT_NOTE, type ParentBankTransferCheckoutDto, type PortalInvoiceDto, type PortalPaymentOptionDto } from "@school-kit/types";

import { classLabel } from "../../../src/lib/family/class-label";
import { getBankDetails, getPaymentOptions, getStudent, listInvoices, startGuardianBankTransfer } from "../../../src/lib/api/portal";
import { queryKeys } from "../../../src/lib/query/keys";
import { runCheckout } from "../../../src/lib/payments/checkout";
import { isStaleCheckoutStatus, resolveMethodSelection } from "../../../src/lib/payments/method-selection";
import { describeOutcome, type CheckoutOutcome } from "../../../src/lib/payments/poll";
import { ApiError, ApiNetworkError } from "../../../src/lib/api/client";
import { useSession } from "../../../src/lib/auth/session";
import { spacing } from "../../../src/theme/tokens";
import { useTheme } from "../../../src/theme/theme-provider";
import {
  Body,
  Button,
  Caption,
  Card,
  CenteredMessage,
  Heading,
  Label,
  Notice,
  Screen,
} from "../../../src/components/ui";
import { FreshnessLabel, useIsOnline } from "../../../src/components/freshness-label";
import { ListRow } from "../../../src/components/layout";
import { DisciplineNotices } from "../../../src/components/discipline-notices";
import { HealthRecord } from "../../../src/components/health-record";
import { HostelCard } from "../../../src/components/hostel-card";
import { LibraryCard } from "../../../src/components/library-card";
import { TransportCard } from "../../../src/components/transport-card";
import { GuardianBankTransfer } from "../../../src/components/guardian-bank-transfer";
import { GuardianInvoiceDownload } from "../../../src/components/guardian-invoice-download";
import { GuardianReceipt } from "../../../src/components/guardian-receipt";
import { StudentPortalAccess } from "../../../src/components/student-portal-access";
import {
  canPay,
  describeInvoiceStatus,
  invoiceBalance,
  transferClipboardText,
  transferDetails,
} from "../../../src/lib/family/fees";

// Fees, extended 2026-09-23 (phone-for-every-role.md D3) with what the web
// portal showed and the app did not: what each fee is FOR, and the school's
// bank account for a transfer. Paying itself was already here.
//
export default function StudentDetailScreen() {
  const router = useRouter();
  const { colors } = useTheme();
  const { id } = useLocalSearchParams<{ id: string }>();
  const { status } = useSession();
  const queryClient = useQueryClient();
  const online = useIsOnline();
  const [outcome, setOutcome] = useState<
    { outcome: CheckoutOutcome; invoice: PortalInvoiceDto } | null
  >(null);
  const [transferNotice, setTransferNotice] = useState<string>();
  const [payError, setPayError] = useState<string | null>(null);
  const [selection, setSelection] = useState<{ invoice: PortalInvoiceDto; installmentId: string | null; amount: number }>();
  const [checkout, setCheckout] = useState<ParentBankTransferCheckoutDto>();
  const [copied, setCopied] = useState(false);

  const studentId = typeof id === "string" ? id : "";

  const studentQuery = useQuery({
    queryKey: queryKeys.student(studentId),
    queryFn: () => getStudent(studentId),
    enabled: studentId.length > 0,
  });

  const invoicesQuery = useQuery({
    queryKey: queryKeys.invoices(studentId),
    queryFn: () => listInvoices(studentId),
    refetchOnMount: "always",
    enabled: studentId.length > 0,
  });

  const bankQuery = useQuery({
    queryKey: queryKeys.bankDetails,
    queryFn: () => getBankDetails(),
    enabled: studentId.length > 0,
    staleTime: 30 * 60_000,
    retry: false,
  });

  const options = useQuery({
    queryKey: ["guardian", "payment-options", studentId], queryFn: () => getPaymentOptions(studentId),
    enabled: studentId.length > 0, retry: false, gcTime: 0,
  });
  // Checkout 2.0: a failed options call (404 included) never means
  // "Paystack is available". No method is offered until the server says
  // which ones exist.
  const refreshFees = useCallback(() => {
    void queryClient.invalidateQueries({ queryKey: queryKeys.invoices(studentId) });
    void queryClient.invalidateQueries({ queryKey: ["guardian", "payment-options", studentId] });
  }, [queryClient, studentId]);
  // Returning to this screen — from the external payment browser, a deep
  // link, or another tab — re-reads fees and methods from the server. The
  // return itself is never proof of payment; this refresh is how the
  // invoice catches up with whatever the server verified.
  const firstFocus = useRef(true);
  useFocusEffect(useCallback(() => {
    if (firstFocus.current) { firstFocus.current = false; return; }
    refreshFees();
  }, [refreshFees]));
  const transferCheckout = useMutation({
    mutationFn: (target: NonNullable<typeof selection>) =>
      startGuardianBankTransfer(studentId, target.invoice.id, target.installmentId ?? undefined),
    onSuccess: setCheckout,
    onError: (error) => {
      if (error instanceof ApiError && isStaleCheckoutStatus(error.status)) refreshFees();
      setPayError(error instanceof Error ? error.message : "Could not start the transfer checkout.");
    },
  });

  const pay = useMutation({
    mutationFn: ({ invoiceId, installmentId }: { invoiceId: string; installmentId?: string }) => runCheckout(studentId, invoiceId, installmentId),
    onMutate: () => {
      setOutcome(null);
      setPayError(null);
    },
    onSuccess: (result, { invoiceId }) => {
      setSelection(undefined);
      setCheckout(undefined);
      const invoice = invoicesQuery.data?.data.find((item) => item.id === invoiceId);
      if (invoice) setOutcome({ outcome: result, invoice });
      // Re-read the invoice from the server rather than adjusting anything
      // locally. CLAUDE.md's Money rules are explicit that the frontend never
      // computes balances — it displays what the API returned.
      void queryClient.invalidateQueries({
        queryKey: queryKeys.invoices(studentId),
      });
    },
    onError: (error) => {
      // 409 = stale balance / method changed / attempt already pending:
      // re-read before the next choice. Selection stays open on failure.
      if (error instanceof ApiError && isStaleCheckoutStatus(error.status)) refreshFees();
      setPayError(
        error instanceof ApiNetworkError
          ? // This is D9 in practice. The mutation was NOT queued for later:
            // it failed now, and the user is told now.
            "You're offline, so this payment wasn't started. Reconnect and try again."
          : error instanceof ApiError && error.status === 409
            ? // A payment already under way for this invoice (the API's
              // double-payment guard). Its own words say to wait; "try again"
              // invited the repeated taps the guard exists to stop.
              error.message
            : "We couldn't start that payment. Please try again.",
      );
    },
  });

  function choosePayment(invoice: PortalInvoiceDto, option: PortalPaymentOptionDto | undefined, installmentId: string | null, amount: number) {
    // Explicit method selection always comes next — even with one method.
    // Tapping Pay never auto-redirects to Paystack and never silently
    // creates a bank-transfer checkout (Checkout 2.0, mirrors portal).
    const selectionState = resolveMethodSelection({
      option, loading: options.isLoading, failed: options.isError,
    });
    if (selectionState.kind !== "methods") return;
    const target = option?.targets.find((item) => item.installmentId === installmentId);
    if (!target?.payableKobo) return;
    setPayError(null);
    setCheckout(undefined);
    setSelection({ invoice, installmentId, amount: target.payableKobo ?? amount });
  }

  if (status !== "authenticated") return <Redirect href="/login" />;

  const student = studentQuery.data;
  const invoices = invoicesQuery.data?.data ?? [];
  // Shown only when the school both switched transfers on and filled the
  // account in (transferDetails); otherwise there is nothing to promise.
  const transfer = transferDetails(bankQuery.data?.bankTransfer);
  const transferSections = (bankQuery.data?.sections ?? []).flatMap((section) => {
    const details = transferDetails(section.bankTransfer);
    return details ? [{ label: section.label, details }] : [];
  });
  const oldestUpdate = Math.min(
    studentQuery.dataUpdatedAt || Infinity,
    invoicesQuery.dataUpdatedAt || Infinity,
  );

  return (
    <Screen>
      <Stack.Screen options={{ headerShown: true, title: "" }} />
      <ScrollView contentContainerStyle={styles.content}>
        {student ? (
          <View style={styles.header}>
            <Heading>
              {[student.firstName, student.lastName].filter(Boolean).join(" ")}
            </Heading>
            <Body muted>
              {student.currentEnrollment
                ? classLabel(student.currentEnrollment.classArm.classLevel.name, student.currentEnrollment.classArm.name)
                : "Not currently enrolled"}
            </Body>
            {/* Deliberately the OLDER of the two timestamps: the screen is
                only as fresh as its stalest part, and quoting the newer one
                would overstate how current the fee figures are. */}
            <FreshnessLabel
              updatedAt={Number.isFinite(oldestUpdate) ? oldestUpdate : 0}
            />
          </View>
        ) : studentQuery.isLoading ? (
          <CenteredMessage>
            <Body muted>Loading…</Body>
          </CenteredMessage>
        ) : (
          <Notice tone="danger">
            {online
              ? "We couldn't load this child's details."
              : "You're offline and there's no saved copy of this page."}
          </Notice>
        )}

        {/* Results sit above fees deliberately: a parent opening their
            child's page is far more often checking how they did than paying
            an invoice, and the results screen is the one thing this app can
            show that nothing else in School Kit currently can. */}
        {/* Phase 9 / CP2.3: approved suspensions and exclusions, at the top
            because a parent must not miss one. Absent when there are none. */}
        <DisciplineNotices studentId={studentId} />

        <ListRow
          icon="ribbon-outline"
          title="Results"
          subtitle="Report cards the school has released."
          onPress={() => router.push(`/students/${studentId}/results`)}
        />

        {/* Homework (the-school-day.md Part B). Above the timetable, because it
            is the thing that changes daily and the timetable changes once a
            term. */}
        <ListRow
          icon="book-outline"
          title="Homework"
          subtitle="What has been set, and when it is due."
          onPress={() => router.push(`/students/${studentId}/homework`)}
        />

        {/* Phase 8 / CP4 — the class timetable the school PUBLISHED (§18 D39). */}
        <ListRow
          icon="calendar-outline"
          title="Timetable"
          subtitle="This term's class timetable, as published by the school."
          onPress={() => router.push(`/students/${studentId}/timetable`)}
        />

        {/* Phase 9 / CP3.1: the child's health record, read-only. */}
        <HealthRecord studentId={studentId} />

        {/* Phase 9 / CP5.3: the child's school bus this term. Absent with no place. */}
        <TransportCard studentId={studentId} />
        {/* Phase 9 / CP6b.2: the child's hostel bed this term. Absent for a day pupil. */}
        <HostelCard studentId={studentId} />
        <LibraryCard studentId={studentId} />

        {/* Portal access sits under Results and above Fees: it is a
            one-off setup action, not something a parent returns to daily. */}
        <StudentPortalAccess
          studentId={studentId}
          studentFirstName={student?.firstName ?? null}
        />

        {outcome ? (
          <Notice tone={describeOutcome(outcome.outcome).tone}>
            {describeOutcome(outcome.outcome, {
              studentName: student
                ? [student.firstName, student.lastName].filter(Boolean).join(" ")
                : null,
              termName: outcome.invoice.term.name,
            }).title}
          </Notice>
        ) : null}
        {payError ? <Notice tone="danger">{payError}</Notice> : null}

        <Label>Fees</Label>

        {invoicesQuery.isLoading ? (
          <Body muted>Loading fees…</Body>
        ) : invoices.length === 0 ? (
          <Body muted>No invoices have been issued yet.</Body>
        ) : (
          <>
          {invoices.filter((invoice) => invoice.status !== "DRAFT").length > 1 ? <GuardianInvoiceDownload studentId={studentId} /> : null}
          {invoices.map((invoice) => {
            const owed = invoiceBalance(invoice);
            const payable = canPay(invoice);
            const option = options.data?.invoices.find((item) => item.invoiceId === invoice.id);
            const methodSelection = resolveMethodSelection({
              option, loading: options.isLoading, failed: options.isError,
            });
            const canStart = methodSelection.kind === "methods";
            const hasPending = (invoice.pendingBankTransferClaims ?? 0) > 0;
            return (
              <Card key={invoice.id}>
                <View style={styles.invoiceHead}>
                  <Label>{invoice.supplementary ? `${invoice.term.name} · supplementary` : invoice.term.name}</Label>
                  <Label>{describeInvoiceStatus(invoice.status)}</Label>
                </View>
                {/* What the fee is FOR — the school's own lines, at the
                    amount the server worked out after its discounts. */}
                {invoice.items.map((item, index) => (
                  <View key={`${invoice.id}-${index}`} style={styles.invoiceLine}>
                    <Body muted>{`${item.categoryName} · ${item.feeName}`}</Body>
                    <Body muted>{formatKobo(item.netAmount)}</Body>
                  </View>
                ))}
                <Body>{formatKobo(invoice.totalDue)} due</Body>
                <Body muted>
                  {formatKobo(invoice.totalPaid)} paid
                  {payable ? ` · ${formatKobo(owed)} outstanding` : " · settled"}
                </Body>
                {invoice.status !== "DRAFT" ? <GuardianInvoiceDownload studentId={studentId} invoiceId={invoice.id} /> : null}
                {(hasPending || transferNotice === invoice.id) && <Card style={{ backgroundColor: colors.tileGold, gap: 6, borderRadius: 14 }}><Heading>Awaiting school confirmation</Heading><Body>Bank transfer submitted. The school will verify the credit before updating your invoice.</Body><Caption>Do not send the same transfer again.</Caption></Card>}
                {payable && (invoice.installments ?? []).filter((item) => item.outstanding > 0).map((item) => <Button key={item.id}
                  title={`Pay instalment · ${formatKobo(item.outstanding)}`} variant="secondary"
                  disabled={!canStart || pay.isPending || transferCheckout.isPending || Boolean(selection)}
                  onPress={() => choosePayment(invoice, option, item.id, item.outstanding)} />)}
                {payable ? (
                  <Button
                    title={`Pay ${formatKobo(owed)}`}
                    // One in-flight checkout at a time, app-wide. Two
                    // concurrent Paystack sessions for the same family is a
                    // duplicate-payment risk, not a convenience.
                    loading={pay.isPending && pay.variables?.invoiceId === invoice.id}
                    disabled={pay.isPending || transferCheckout.isPending || !canStart || Boolean(selection)}
                    onPress={() => choosePayment(invoice, option, null, owed)}
                  />
                ) : null}
                {payable ? <Caption>{ONLINE_PAYMENT_NOTE}</Caption> : null}
                {payable && methodSelection.kind === "loading" && <Caption>Checking available payment methods…</Caption>}
                {payable && methodSelection.kind === "none" && <Caption>No payment method is available online. Contact the school to pay this invoice.</Caption>}
                {payable && methodSelection.kind === "unavailable" && <>
                  <Caption>Could not check payment methods.</Caption>
                  <Button title="Retry payment methods" variant="secondary" onPress={() => void options.refetch()} />
                </>}
                {selection?.invoice.id === invoice.id && <View style={{ gap: spacing.sm }}>
                  {checkout ? <GuardianBankTransfer key={checkout.id} checkout={checkout} onDone={(claim) => {
                    setTransferNotice(claim.invoiceId);
                    setCheckout(undefined);
                    setSelection(undefined);
                    void invoicesQuery.refetch().then((result) => {
                      if (result.isSuccess) setTransferNotice((current) => current === invoice.id ? undefined : current);
                    });
                  }} /> : <Card style={{ borderRadius: 18, gap: 16 }}>
                    <Caption>SchoolKit · Secure checkout</Caption>
                    <View style={{ backgroundColor: colors.background, borderRadius: 12, padding: 16, gap: 6 }}><Caption>Payment summary</Caption><Heading>{formatKobo(selection.amount)}</Heading><Body muted>{invoice.term.name}</Body></View>
                    <Heading>Choose how to pay</Heading>
                    <Caption>Select your preferred payment method.</Caption>
                    {option?.methods.paystack.available && <Button title="Pay with Paystack"
                      loading={pay.isPending} disabled={pay.isPending || transferCheckout.isPending}
                      onPress={() => pay.mutate({ invoiceId: invoice.id, installmentId: selection.installmentId ?? undefined })} />}
                    {option?.methods.bankTransfer.available && <Button title="Direct bank transfer" variant="secondary"
                      loading={transferCheckout.isPending} disabled={transferCheckout.isPending || pay.isPending} onPress={() => transferCheckout.mutate(selection)} />}
                    {!option?.methods.paystack.available && !option?.methods.bankTransfer.available
                      && <Caption>No payment method is available online. Contact the school to pay this invoice.</Caption>}
                    {payError ? <Notice tone="danger">{payError}</Notice> : null}
                  </Card>}
                  <Button title="Back to invoice" variant="secondary" disabled={transferCheckout.isPending || pay.isPending} onPress={() => { setCheckout(undefined); setSelection(undefined); }} />
                </View>}
                {invoice.receipts?.map((receipt) => <View key={receipt.paymentId} style={{ gap: spacing.sm }}>
                  <Caption>{receipt.method.replaceAll("_", " ")} · Received {formatKobo(receipt.amountKobo)} · Applied {formatKobo(receipt.appliedKobo)}{receipt.unappliedKobo > 0 ? ` · Held for school review ${formatKobo(receipt.unappliedKobo)}` : ""}{receipt.receiptAvailable && receipt.receiptNumber ? ` · ${receipt.receiptNumber}` : ""}</Caption>
                  {receipt.receiptAvailable ? <GuardianReceipt studentId={studentId} paymentId={receipt.paymentId} />
                    : receipt.receiptStatus === "PENDING" ? <Caption>Receipt being prepared</Caption>
                      : receipt.receiptStatus === "FAILED" ? <Caption>Receipt delayed. Contact the school if it remains unavailable.</Caption>
                        : receipt.receiptStatus === "UNAPPLIED" ? <Caption>Funds awaiting reconciliation</Caption>
                          : receipt.receiptStatus === "VOID" ? <Caption>Payment reversed</Caption> : null}
                </View>)}
              </Card>
            );
          })}
          </>
        )}

        {!!invoicesQuery.data?.withdrawnPendingTransferCount && (
          <Card>
            <Label>Transfers awaiting school verification</Label>
            <Caption>Pending transfers for cancelled invoices: {invoicesQuery.data.withdrawnPendingTransferCount}</Caption>
          </Card>
        )}

        {!!invoicesQuery.data?.historicalReceipts?.length && (
          <Card>
            <Label>Payments on withdrawn invoices</Label>
            {invoicesQuery.data.historicalReceipts.map((receipt) => (
              <View key={receipt.paymentId} style={{ gap: spacing.sm }}>
                <Caption>Funds received: {formatKobo(receipt.amountKobo)} · Applied: {formatKobo(receipt.appliedKobo)}{receipt.unappliedKobo > 0 ? ` · Held for school review: ${formatKobo(receipt.unappliedKobo)}` : ""}{receipt.receiptNumber ? ` · ${receipt.receiptNumber}` : ""}</Caption>
                {receipt.receiptAvailable ? <GuardianReceipt studentId={studentId} paymentId={receipt.paymentId} />
                  : <Caption>{receipt.receiptStatus === "VOID" ? "Payment reversed" : receipt.receiptStatus === "UNAPPLIED" ? "Funds awaiting reconciliation" : "Receipt unavailable"}</Caption>}
              </View>
            ))}
          </Card>
        )}

        {transferSections.map((section) => (
          <Card key={section.label}>
            <Label>{`Or pay by bank transfer (${section.label})`}</Label>
            <Heading>{section.details.bankAccountNumber}</Heading>
            <Body muted>{`${section.details.bankName} · ${section.details.bankAccountName}`}</Body>
            <Body muted>
              {`Use ${student?.admissionNumber ?? "your child's admission number"} as the reference so the school knows who paid. A transfer shows here once the school records it.`}
            </Body>
          </Card>
        ))}

        {transfer ? (
          <Card>
            <Label>Or pay by bank transfer</Label>
            <Heading>{transfer.bankAccountNumber}</Heading>
            <Body muted>{`${transfer.bankName} · ${transfer.bankAccountName}`}</Body>
            <Body muted>
              {`Use ${student?.admissionNumber ?? "your child's admission number"} as the reference so the school knows who paid. A transfer shows here once the school records it.`}
            </Body>
            <Button
              title={copied ? "Copied" : "Copy account details"}
              variant="secondary"
              onPress={() => {
                if (!transfer) return;
                void Clipboard.setStringAsync(
                  transferClipboardText(transfer, student?.admissionNumber ?? ""),
                ).then(() => setCopied(true));
              }}
            />
          </Card>
        ) : null}

        <Caption>Receipts are issued by the school — ask the office and they will send yours.</Caption>
      </ScrollView>
    </Screen>
  );
}

const styles = StyleSheet.create({
  content: { gap: spacing.sm, paddingBottom: spacing.xl },
  invoiceHead: { flexDirection: "row", justifyContent: "space-between", gap: spacing.sm },
  invoiceLine: { flexDirection: "row", justifyContent: "space-between", gap: spacing.sm },
  header: { gap: spacing.xs, marginBottom: spacing.sm },
});
