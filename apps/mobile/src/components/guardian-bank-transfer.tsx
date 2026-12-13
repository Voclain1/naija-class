import { useEffect, useRef, useState } from "react";
import { TextInput, View } from "react-native";
import * as Clipboard from "expo-clipboard";
import * as Crypto from "expo-crypto";
import * as FileSystem from "expo-file-system/legacy";
import * as DocumentPicker from "expo-document-picker";
import { BANK_TRANSFER_LIMITS, formatKobo, submitBankTransferClaimSchema, type ParentBankTransferCheckoutDto, type ParentBankTransferClaimDto } from "@school-kit/types";
import { apiFetch } from "../lib/api/client";
import { uploadMultipart } from "../lib/api/native-upload";
import { Body, Button, Caption, Card, Heading, Notice } from "./ui";
import { useTheme } from "../theme/theme-provider";

export function GuardianBankTransfer({ checkout, onDone }: {
  checkout: ParentBankTransferCheckoutDto; onDone: (claim: ParentBankTransferClaimDto) => void;
}) {
  const { colors } = useTheme();
  const [amount, setAmount] = useState("");
  const [payer, setPayer] = useState("");
  const [date, setDate] = useState(() => new Date(Date.now() + 3_600_000).toISOString().slice(0, 16).replace("T", " "));
  const [reference, setReference] = useState("");
  const [proof, setProof] = useState<DocumentPicker.DocumentPickerAsset>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [copied, setCopied] = useState(false);
  const key = useRef<{ payload: string; value: string } | undefined>(undefined);
  const sending = useRef(false);
  useEffect(() => {
    const uri = proof?.uri;
    return () => { if (uri) void FileSystem.deleteAsync(uri, { idempotent: true }).catch(() => undefined); };
  }, [proof]);
  const destination = checkout.destination;
  const style = { borderWidth: 1, borderColor: colors.border, borderRadius: 10, padding: 12, color: colors.foreground, backgroundColor: colors.card } as const;

  async function attach() {
    try {
      const result = await DocumentPicker.getDocumentAsync({ type: [...BANK_TRANSFER_LIMITS.proofMimeTypes], copyToCacheDirectory: true });
      if (result.canceled) return;
      const file = result.assets[0];
      if (!file?.mimeType || (file.size ?? 0) > BANK_TRANSFER_LIMITS.proofMaxBytes) {
        setError("Choose a PNG, JPEG or PDF of 5 MiB or less.");
        return;
      }
      setError("");
      setProof(file);
    } catch {
      setError("Could not open the file picker. Try again.");
    }
  }

  async function submit() {
    if (sending.current || !destination || checkout.superseded) return;
    const parts = /^(\d{1,10})(?:\.(\d{1,2}))?$/.exec(amount.trim());
    const creditTime = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/.test(date) ? new Date(date.replace(" ", "T") + ":00+01:00") : null;
    const parsed = submitBankTransferClaimSchema.safeParse({
      amountKobo: parts ? (BigInt(parts[1]!) * 100n + BigInt((parts[2] ?? "").padEnd(2, "0"))).toString() : "",
      payerName: payer, transferredAt: creditTime && Number.isFinite(+creditTime) ? creditTime.toISOString() : "",
      bankReference: reference,
    });
    if (!parsed.success) {
      setError("Check the amount, payer name, transfer date and reference.");
      return;
    }
    const parameters: Record<string, string> = { amountKobo: String(parsed.data.amountKobo), payerName: parsed.data.payerName, transferredAt: parsed.data.transferredAt,
      ...(parsed.data.bankReference ? { bankReference: parsed.data.bankReference } : {}) };
    const payload = JSON.stringify([parameters, proof?.uri]);
    let currentKey = key.current;
    if (currentKey?.payload !== payload) {
      currentKey = { payload, value: Crypto.randomUUID() };
      key.current = currentKey;
    }
    const headers = { "Idempotency-Key": currentKey.value };
    const path = `/portal/bank-transfer/checkouts/${encodeURIComponent(checkout.id)}/claims`;
    sending.current = true;
    setBusy(true);
    setError("");
    try {
      if (proof?.mimeType) {
        onDone(await uploadMultipart<ParentBankTransferClaimDto>(path, {
          fileUri: proof.uri, mimeType: proof.mimeType, fieldName: "proof", parameters, headers,
        }));
      } else {
        const body = new FormData();
        for (const [name, value] of Object.entries(parameters)) body.append(name, value);
        onDone(await apiFetch<ParentBankTransferClaimDto>(path, { method: "POST", headers, body }));
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not report the transfer.");
    } finally {
      sending.current = false;
      setBusy(false);
    }
  }

  if (!destination || checkout.superseded) return <Notice tone="danger">Bank details changed. Do not send a transfer to the previous account. Start a new checkout, or contact your school if you already sent money.</Notice>;
  const expired = Date.parse(checkout.expiresAt) <= Date.now();
  return <Card style={{ gap: 16, borderRadius: 18 }}>
    <Caption>SchoolKit · Secure checkout</Caption>
    <View style={{ backgroundColor: colors.background, borderRadius: 12, padding: 16, gap: 6 }}>
      <Caption>Amount payable</Caption><Heading>{formatKobo(checkout.currentPayableKobo)}</Heading>
    </View>
    {checkout.amountChangedSinceIssued && <Notice tone="warning">The amount due has changed since this checkout was issued. Check the updated amount above and report only what you transferred.</Notice>}
    {expired
      ? <Notice tone="danger">This checkout expired. Go back and start a new checkout before sending money.</Notice>
      : <Caption>{`Use these details before ${new Date(checkout.expiresAt).toLocaleString("en-NG", { timeZone: "Africa/Lagos", dateStyle: "medium", timeStyle: "short" })} WAT.`}</Caption>}
    <Heading>Bank details</Heading>
    <Body>{destination.bankName}</Body><Caption>{destination.accountName}</Caption>
    <Heading>{destination.accountNumber}</Heading>
    <Button title={copied ? "Copied" : "Copy account number"} variant="secondary"
      onPress={() => void Clipboard.setStringAsync(destination.accountNumber).then(() => setCopied(true)).catch(() => setError("Could not copy the account number."))} />
    <View style={{ gap: 4 }}><Caption>Transfer reference — put this in the narration</Caption><Body>{checkout.referenceCode}</Body><Button title="Copy reference" variant="secondary" onPress={() => void Clipboard.setStringAsync(checkout.referenceCode).catch(() => setError("Could not copy the reference."))} /></View>
    <Caption>After sending the transfer, report it below. A pending report does not change your balance — your school checks the credit before recording payment.</Caption>
    <View style={{ gap: 12, borderTopWidth: 1, borderTopColor: colors.border, paddingTop: 16 }}>
      <Heading>Confirm your transfer</Heading>
      <Caption>Enter the details of the payment you sent.</Caption>
      <TextInput placeholderTextColor={colors.mutedForeground} style={style} accessibilityLabel="Amount transferred" placeholder="Amount transferred (₦)" keyboardType="decimal-pad" value={amount} onChangeText={setAmount} />
      <TextInput placeholderTextColor={colors.mutedForeground} style={style} accessibilityLabel="Payer account name" placeholder="Payer account name" maxLength={120} value={payer} onChangeText={setPayer} />
      <Caption>Transfer date and time in WAT (YYYY-MM-DD HH:mm)</Caption>
      <TextInput placeholderTextColor={colors.mutedForeground} style={style} accessibilityLabel="Transfer date and time in WAT" value={date} onChangeText={setDate} />
      <TextInput placeholderTextColor={colors.mutedForeground} style={style} accessibilityLabel="Bank transaction reference" placeholder="Bank transaction reference (optional)" maxLength={64} value={reference} onChangeText={setReference} />
      <Button title={proof ? `Replace proof · ${proof.name}` : "Attach proof (optional)"} variant="secondary" disabled={busy} onPress={() => void attach()} />
      {proof ? <Button title="Remove proof" variant="secondary" disabled={busy} onPress={() => setProof(undefined)} /> : null}
      {error ? <Notice tone="danger">{error}</Notice> : null}
      <Button title="I’ve made the transfer" loading={busy} disabled={busy || expired} onPress={() => void submit()} />
    </View>
  </Card>;
}
