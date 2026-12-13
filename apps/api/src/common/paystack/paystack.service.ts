import * as crypto from "node:crypto";

import { Injectable, Logger } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";

import { ConflictError, InternalError } from "@school-kit/types";

// ---------------------------------------------------------------------------
// Paystack API response shapes (only the fields we use)
// ---------------------------------------------------------------------------

interface PaystackInitData {
  authorization_url: string;
  access_code: string;
  reference: string;
}

interface PaystackInitResponse {
  status: boolean;
  message: string;
  data: PaystackInitData;
}

export interface PaystackVerifyData {
  status: string; // "success" | "failed" | "abandoned" | "pending" | ...
  reference: string;
  amount: number; // in kobo
  paid_at: string | null; // ISO 8601
  metadata: unknown;
  channel: string;
  currency: string;
  fees: number | null;
  customer: { email: string };
  split?: { split_code?: string } | null;
}

interface PaystackVerifyResponse {
  status: boolean;
  message: string;
  data: PaystackVerifyData;
}

export interface PaystackRefundData {
  id: number;         // Paystack refund ID
  amount: number;     // kobo
  status: string;
  transaction: string; // Paystack transaction reference
}

interface PaystackRefundResponse {
  status: boolean;
  message: string;
  data: PaystackRefundData;
}

// ---------------------------------------------------------------------------
// Payroll CP4 — bank account resolution, transfer recipients, transfers,
// balance check. Paystack API response shapes (only the fields we use).
// ---------------------------------------------------------------------------

export interface PaystackResolvedAccount {
  account_number: string;
  account_name: string;
  bank_id: number;
}

interface PaystackResolveResponse {
  status: boolean;
  message: string;
  data: PaystackResolvedAccount;
}

export interface PaystackTransferRecipientData {
  recipient_code: string;
  active: boolean;
}

interface PaystackTransferRecipientResponse {
  status: boolean;
  message: string;
  data: PaystackTransferRecipientData;
}

export interface PaystackTransferData {
  transfer_code: string;
  status: string; // "pending" | "success" | "otp" | ...
  reference: string;
  amount: number; // kobo
}

interface PaystackTransferResponse {
  status: boolean;
  message: string;
  data: PaystackTransferData;
}

export interface PaystackBalance {
  currency: string;
  balance: number; // kobo
}

interface PaystackBalanceResponse {
  status: boolean;
  message: string;
  data: PaystackBalance[];
}

// ---------------------------------------------------------------------------
// Subaccount routing (compressed plan-first, 2026-07-31) — school pastes a
// subaccount code into Settings -> Payments.
//
// CORRECTED 2026-08-15: this comment (and the settings page, and the schema)
// used to say the school creates that subaccount in "their own Paystack
// dashboard". It cannot. Paystack subaccounts belong to the integration that
// created them, and this service authenticates with a single platform-wide
// PAYSTACK_SECRET_KEY (phase-4.md §8 D4), so a code from a school's own
// integration is invisible to the lookup below and always 404s. Setup is
// assisted — see docs/modules/paystack-assisted-setup.md.
//
// GET /subaccount/:code is used
// ONLY as an eager, save-time sanity check (mirrors resolveAccount/
// createTransferRecipient's "verify at the low-stakes save step, not later"
// pattern) — it is never used to derive a split, since the split decision
// (0% platform cut) makes the subaccount's own stored percentage_charge
// irrelevant. See PaystackInitParams.bearer below for why.
// ---------------------------------------------------------------------------

export interface PaystackSubaccountData {
  subaccount_code: string;
  business_name: string;
  active: boolean;
}

interface PaystackSubaccountResponse {
  status: boolean;
  message: string;
  data: PaystackSubaccountData;
}

export interface PaystackSplitData {
  id: number;
  name: string;
  type: "percentage" | "flat";
  currency: string;
  split_code: string;
  active: boolean;
  domain: "test" | "live";
  bearer_type: "subaccount" | "account" | "all-proportional" | "all";
  // Paystack accepts a subaccount code on create but fetch returns the
  // numeric subaccount id here. Verify it against the sole nested object.
  bearer_subaccount: string | number | null;
  subaccounts: Array<{
    share: number;
    subaccount: { id?: number; subaccount_code: string };
  }>;
}

interface PaystackSplitResponse {
  status: boolean;
  message: string;
  data: PaystackSplitData;
}

interface PaystackSplitListResponse {
  status: boolean;
  message: string;
  data: PaystackSplitData[];
}

export interface PaystackCustomerData {
  customer_code: string;
  email: string;
}

interface PaystackCustomerResponse {
  status: boolean;
  message: string;
  data: PaystackCustomerData;
}

export interface PaystackPaymentRequestData {
  id: number;
  request_code: string;
  amount: number;
  currency: string;
  status: string;
  archived: boolean;
  split_code: string | null;
  metadata: Record<string, unknown> | null;
  customer: { customer_code: string; email: string };
  transactions?: Array<{
    reference: string;
    status: string;
    amount: number;
    currency?: string;
    paid_at?: string | null;
  }>;
}

interface PaystackPaymentRequestResponse {
  status: boolean;
  message: string;
  data: PaystackPaymentRequestData;
}

// ---------------------------------------------------------------------------
// Params for initializeTransaction
// ---------------------------------------------------------------------------

export interface PaystackInitParams {
  amount: number; // kobo
  email: string;
  reference: string;
  callbackUrl?: string;
  metadata?: Record<string, unknown>;
  // Subaccount routing — omit entirely for a manual-only school (never pass
  // an empty/undefined subaccount string; Paystack treats presence of the
  // key as "split this transaction").
  //
  // No transaction_charge is ever passed: the business decision (2026-07-31)
  // is a 0% platform cut, so there is nothing for SchoolKit's main account to
  // take — 100% goes to the subaccount via whatever percentage_charge the
  // school configured on their own Paystack dashboard (which for a 0%-cut
  // subaccount the school would leave at 0, since there's no split partner
  // to configure a percentage for).
  subaccount?: string;
  // Paystack's own transaction fee is borne by the subaccount, not
  // SchoolKit's main account — matches "the school gets 100%, same fee
  // they'd pay using Paystack directly with no middleman." Only meaningful
  // when `subaccount` is set; defaults to Paystack's own default ("account")
  // if omitted, which would incorrectly make SchoolKit absorb the fee for a
  // 0%-cut arrangement.
  bearer?: "account" | "subaccount";
}

// ---------------------------------------------------------------------------
// Service
// ---------------------------------------------------------------------------

@Injectable()
export class PaystackService {
  private readonly logger = new Logger(PaystackService.name);
  private readonly secretKey: string;
  private readonly baseUrl = "https://api.paystack.co";

  constructor(private readonly config: ConfigService) {
    const key = config.get<string>("PAYSTACK_SECRET_KEY");
    if (!key) {
      this.logger.warn("PAYSTACK_SECRET_KEY is not set — Paystack payments will fail at runtime");
    }
    this.secretKey = key ?? "";
  }

  isConfigured(): boolean {
    return this.secretKey.trim().length > 0;
  }

  // ─── Initialize transaction ────────────────────────────────────────────────

  async initializeTransaction(params: PaystackInitParams): Promise<PaystackInitData> {
    if (!this.secretKey) {
      throw new Error("PAYSTACK_SECRET_KEY is not configured on this server");
    }
    const body: Record<string, unknown> = {
      amount: params.amount,
      email: params.email,
      reference: params.reference,
    };
    if (params.callbackUrl) body.callback_url = params.callbackUrl;
    if (params.metadata) body.metadata = params.metadata;
    if (params.subaccount) {
      body.subaccount = params.subaccount;
      body.bearer = params.bearer ?? "subaccount";
    }

    const res = await fetch(`${this.baseUrl}/transaction/initialize`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${this.secretKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(15_000),
    });

    if (!res.ok) {
      this.logger.error(`Paystack init failed: HTTP ${res.status}`);
      throw new InternalError(
        "PAYSTACK_INIT_FAILED",
        `Paystack transaction initialization failed (HTTP ${res.status}).`,
      );
    }

    const json = (await res.json()) as PaystackInitResponse;
    if (!json.status) {
      this.logger.error("Paystack init rejected");
      throw new InternalError("PAYSTACK_INIT_FAILED", "Paystack rejected the transaction request.");
    }

    return json.data;
  }

  // ─── Verify transaction ────────────────────────────────────────────────────

  async verifyTransaction(reference: string): Promise<PaystackVerifyData> {
    if (!this.secretKey) {
      throw new Error("PAYSTACK_SECRET_KEY is not configured on this server");
    }
    const encodedRef = encodeURIComponent(reference);
    const res = await fetch(`${this.baseUrl}/transaction/verify/${encodedRef}`, {
      headers: { Authorization: `Bearer ${this.secretKey}` },
      signal: AbortSignal.timeout(15_000),
    });

    if (!res.ok) {
      this.logger.error(`Paystack verify failed: HTTP ${res.status}`);
      throw new InternalError(
        "PAYSTACK_VERIFY_FAILED",
        `Paystack transaction verification failed (HTTP ${res.status}).`,
      );
    }

    const json = (await res.json()) as PaystackVerifyResponse;
    if (!json.status) {
      this.logger.error("Paystack verify rejected");
      throw new InternalError("PAYSTACK_VERIFY_FAILED", "Paystack rejected the transaction request.");
    }

    return json.data;
  }

  // ─── Refund transaction ───────────────────────────────────────────────────

  // Calls Paystack POST /refund to return money to the payer.
  // reference: the original transaction reference ("PSK-{schoolId}-{paymentId}").
  // amount: refund amount in kobo (must equal payment amount — partial refunds
  //   are not supported in slice 11).
  // Returns the Paystack refund object whose `id` is stored as paystackRefundRef.
  async refundTransaction(reference: string, amount: number): Promise<PaystackRefundData> {
    if (!this.secretKey) {
      throw new Error("PAYSTACK_SECRET_KEY is not configured on this server");
    }
    const res = await fetch(`${this.baseUrl}/refund`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${this.secretKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ transaction: reference, amount }),
    });

    if (!res.ok) {
      const text = await res.text().catch(() => "<no body>");
      this.logger.error(`Paystack refund failed: ${res.status} ${text}`);
      throw new Error(`Paystack refund failed (HTTP ${res.status}): ${text}`);
    }

    const json = (await res.json()) as PaystackRefundResponse;
    if (!json.status) {
      this.logger.error(`Paystack refund rejected: ${json.message}`);
      throw new Error(`Paystack refund rejected: ${json.message}`);
    }

    return json.data;
  }

  // ─── Payroll CP4: resolve account, create recipient, transfer, balance ────

  // Resolves an account number + bank code to the bank's own record of the
  // account holder's name. Callers (StaffBankAccountService) use this TWICE:
  // once for the operator-facing "verify" preview, and again server-side at
  // create time to independently re-derive the name rather than trusting
  // whatever the client echoes back — never trust a client-supplied value
  // for something this consequential.
  async resolveAccount(accountNumber: string, bankCode: string): Promise<PaystackResolvedAccount> {
    if (!this.secretKey) {
      throw new Error("PAYSTACK_SECRET_KEY is not configured on this server");
    }
    const params = new URLSearchParams({ account_number: accountNumber, bank_code: bankCode });
    const res = await fetch(`${this.baseUrl}/bank/resolve?${params.toString()}`, {
      headers: { Authorization: `Bearer ${this.secretKey}` },
    });

    if (!res.ok) {
      const text = await res.text().catch(() => "<no body>");
      this.logger.error(`Paystack account resolve failed: ${res.status} ${text}`);
      throw new InternalError(
        "PAYSTACK_RESOLVE_FAILED",
        `Could not resolve this account number (HTTP ${res.status}). Check the bank and account number.`,
      );
    }

    const json = (await res.json()) as PaystackResolveResponse;
    if (!json.status) {
      this.logger.error(`Paystack account resolve rejected: ${json.message}`);
      throw new InternalError("PAYSTACK_RESOLVE_FAILED", json.message);
    }

    return json.data;
  }

  // Creates a Paystack Transfer Recipient — eager, at bank-account-save time
  // (plan-first D2), not lazily at first transfer. A bad account surfaces
  // here, during the low-stakes "add bank details" step, not later during a
  // time-pressured payroll run.
  async createTransferRecipient(params: {
    name: string;
    accountNumber: string;
    bankCode: string;
  }): Promise<PaystackTransferRecipientData> {
    if (!this.secretKey) {
      throw new Error("PAYSTACK_SECRET_KEY is not configured on this server");
    }
    const res = await fetch(`${this.baseUrl}/transferrecipient`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${this.secretKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        type: "nuban",
        name: params.name,
        account_number: params.accountNumber,
        bank_code: params.bankCode,
        currency: "NGN",
      }),
    });

    if (!res.ok) {
      const text = await res.text().catch(() => "<no body>");
      this.logger.error(`Paystack recipient creation failed: ${res.status} ${text}`);
      throw new InternalError(
        "PAYSTACK_RECIPIENT_FAILED",
        `Could not register this bank account with Paystack (HTTP ${res.status}).`,
      );
    }

    const json = (await res.json()) as PaystackTransferRecipientResponse;
    if (!json.status) {
      this.logger.error(`Paystack recipient creation rejected: ${json.message}`);
      throw new InternalError("PAYSTACK_RECIPIENT_FAILED", json.message);
    }

    return json.data;
  }

  // GET /balance — the pre-flight check every transfer must pass (plan-first
  // D3). Returns the NGN balance in kobo. This is the PLATFORM's single
  // shared Paystack balance, not a per-school balance — see the CP3/CP4
  // plan-firsts' documented interim-state decision.
  async getBalance(): Promise<PaystackBalance> {
    if (!this.secretKey) {
      throw new Error("PAYSTACK_SECRET_KEY is not configured on this server");
    }
    const res = await fetch(`${this.baseUrl}/balance`, {
      headers: { Authorization: `Bearer ${this.secretKey}` },
    });

    if (!res.ok) {
      const text = await res.text().catch(() => "<no body>");
      this.logger.error(`Paystack balance check failed: ${res.status} ${text}`);
      throw new InternalError(
        "PAYSTACK_BALANCE_FAILED",
        `Could not check the Paystack balance (HTTP ${res.status}).`,
      );
    }

    const json = (await res.json()) as PaystackBalanceResponse;
    if (!json.status) {
      this.logger.error(`Paystack balance check rejected: ${json.message}`);
      throw new InternalError("PAYSTACK_BALANCE_FAILED", json.message);
    }

    const ngn = json.data.find((b) => b.currency === "NGN");
    if (!ngn) {
      throw new InternalError("PAYSTACK_BALANCE_FAILED", "No NGN balance returned by Paystack.");
    }
    return ngn;
  }

  // POST /transfer — initiates a transfer from the platform's balance to a
  // previously-created recipient. reference: "PST-{schoolId}-{payrollItemId}",
  // mirroring parsePaystackReference's existing "PSK-{schoolId}-{paymentId}"
  // convention so the webhook handler can route without a lookup table.
  async initiateTransfer(params: {
    amount: number;
    recipientCode: string;
    reference: string;
    reason: string;
  }): Promise<PaystackTransferData> {
    if (!this.secretKey) {
      throw new Error("PAYSTACK_SECRET_KEY is not configured on this server");
    }
    const res = await fetch(`${this.baseUrl}/transfer`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${this.secretKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        source: "balance",
        amount: params.amount,
        recipient: params.recipientCode,
        reference: params.reference,
        reason: params.reason,
      }),
    });

    if (!res.ok) {
      const text = await res.text().catch(() => "<no body>");
      this.logger.error(`Paystack transfer initiation failed: ${res.status} ${text}`);
      throw new InternalError(
        "PAYSTACK_TRANSFER_FAILED",
        `Paystack transfer initiation failed (HTTP ${res.status}).`,
      );
    }

    const json = (await res.json()) as PaystackTransferResponse;
    if (!json.status) {
      this.logger.error(`Paystack transfer initiation rejected: ${json.message}`);
      throw new InternalError("PAYSTACK_TRANSFER_FAILED", json.message);
    }

    return json.data;
  }

  // ─── Subaccount lookup (eager verification at save-time) ──────────────────

  // GET /subaccount/:code — called from SchoolsService.patchMe whenever a
  // school (re)pastes the subaccount code we issued them, so a typo or
  // dead/deactivated code is caught at the low-stakes settings-save step,
  // not the first time
  // a parent tries to pay. Returns business_name so the admin can visually
  // confirm "is this actually my school's Paystack account" before saving.
  async getSubaccount(code: string): Promise<PaystackSubaccountData> {
    if (!this.secretKey) {
      throw new Error("PAYSTACK_SECRET_KEY is not configured on this server");
    }
    const encodedCode = encodeURIComponent(code);
    const res = await fetch(`${this.baseUrl}/subaccount/${encodedCode}`, {
      headers: { Authorization: `Bearer ${this.secretKey}` },
    });

    if (!res.ok) {
      const text = await res.text().catch(() => "<no body>");
      this.logger.warn(`Paystack subaccount lookup failed: ${res.status} ${text}`);
      // ConflictError (not InternalError) deliberately — unlike every other
      // Paystack failure in this file, this is a client mistake (a typo'd or
      // stale code), not our server or Paystack breaking. ConflictError's
      // (code, message) constructor also puts the friendly sentence in
      // `.message` rather than `.details`, so the admin settings page (which
      // just displays ApiError.message) shows real guidance, not a bare code
      // string — InternalError has no such constructor and would show
      // "PAYSTACK_SUBACCOUNT_NOT_FOUND" verbatim to the user.
      throw new ConflictError(
        "PAYSTACK_SUBACCOUNT_NOT_FOUND",
        `Could not find a Paystack subaccount with code "${code}". Check it against the code we sent you — a subaccount created in your own Paystack dashboard won't work here.`,
      );
    }

    const json = (await res.json()) as PaystackSubaccountResponse;
    if (!json.status) {
      this.logger.warn(`Paystack subaccount lookup rejected: ${json.message}`);
      throw new ConflictError("PAYSTACK_SUBACCOUNT_NOT_FOUND", json.message);
    }

    return json.data;
  }

  // One durable-link split per school. The deterministic name is the
  // reconciliation key when Paystack creates the object but the HTTP response
  // is lost before our database commit. School ids are opaque and contain no
  // PII. Payment Request metadata cannot be attached to a split object.
  async ensureSchoolPercentageSplit(params: {
    schoolId: string;
    subaccountCode: string;
  }): Promise<PaystackSplitData> {
    if (!this.secretKey) {
      throw new Error("PAYSTACK_SECRET_KEY is not configured on this server");
    }
    const name = `SchoolKit school ${params.schoolId}`;
    const search = new URLSearchParams({ name, active: "true", perPage: "100" });
    const listRes = await fetch(`${this.baseUrl}/split?${search.toString()}`, {
      headers: { Authorization: `Bearer ${this.secretKey}` },
    });
    if (!listRes.ok) {
      throw new InternalError(
        "PAYSTACK_SPLIT_LOOKUP_FAILED",
        `Could not reconcile this school's Paystack split (HTTP ${listRes.status}).`,
      );
    }
    const listed = (await listRes.json()) as PaystackSplitListResponse;
    if (!listed.status) {
      throw new InternalError("PAYSTACK_SPLIT_LOOKUP_FAILED", listed.message);
    }
    const matches = listed.data.filter((candidate) => candidate.name === name && candidate.active);
    if (matches.length > 1) {
      throw new ConflictError(
        "PAYSTACK_SPLIT_DUPLICATE",
        "More than one active Paystack split exists for this school; resolve the duplicate before enabling payments.",
      );
    }

    let split = matches[0];
    if (!split) {
      const createRes = await fetch(`${this.baseUrl}/split`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${this.secretKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          name,
          type: "percentage",
          currency: "NGN",
          subaccounts: [{ subaccount: params.subaccountCode, share: 100 }],
          bearer_type: "subaccount",
          bearer_subaccount: params.subaccountCode,
        }),
      });
      if (!createRes.ok) {
        const text = await createRes.text().catch(() => "<no body>");
        this.logger.error(`Paystack split creation failed: ${createRes.status} ${text}`);
        throw new InternalError(
          "PAYSTACK_SPLIT_CREATE_FAILED",
          `Could not create this school's Paystack split (HTTP ${createRes.status}).`,
        );
      }
      const created = (await createRes.json()) as PaystackSplitResponse;
      if (!created.status) {
        throw new InternalError("PAYSTACK_SPLIT_CREATE_FAILED", created.message);
      }
      split = created.data;
    }

    // Always fetch the saved object. Creation/list acceptance alone is not
    // proof that Paystack persisted every load-bearing routing field (the
    // Payment Request spike demonstrated silent field dropping).
    const fetched = await this.getSplit(split.split_code);
    this.assertSchoolPercentageSplit(fetched, params.subaccountCode);
    return fetched;
  }

  async getSplit(code: string): Promise<PaystackSplitData> {
    if (!this.secretKey) {
      throw new Error("PAYSTACK_SECRET_KEY is not configured on this server");
    }
    const res = await fetch(`${this.baseUrl}/split/${encodeURIComponent(code)}`, {
      headers: { Authorization: `Bearer ${this.secretKey}` },
    });
    if (!res.ok) {
      throw new InternalError(
        "PAYSTACK_SPLIT_LOOKUP_FAILED",
        `Could not verify this school's Paystack split (HTTP ${res.status}).`,
      );
    }
    const json = (await res.json()) as PaystackSplitResponse;
    if (!json.status) throw new InternalError("PAYSTACK_SPLIT_LOOKUP_FAILED", json.message);
    return json.data;
  }

  assertSchoolPercentageSplit(split: PaystackSplitData, subaccountCode: string): void {
    const only = split.subaccounts[0];
    const expectedDomain = this.secretKey.startsWith("sk_test_") ? "test" : "live";
    if (
      !split.active ||
      split.domain !== expectedDomain ||
      split.type !== "percentage" ||
      split.currency !== "NGN" ||
      split.bearer_type !== "subaccount" ||
      (split.bearer_subaccount !== subaccountCode &&
        split.bearer_subaccount !== only?.subaccount.id) ||
      split.subaccounts.length !== 1 ||
      only?.subaccount.subaccount_code !== subaccountCode ||
      only.share !== 100
    ) {
      throw new ConflictError(
        "PAYSTACK_SPLIT_MISMATCH",
        "Paystack saved a split that does not match the required school-only percentage routing.",
      );
    }
  }

  async createCustomer(params: {
    email: string;
    firstName: string;
    lastName: string;
  }): Promise<PaystackCustomerData> {
    if (!this.secretKey) throw new Error("PAYSTACK_SECRET_KEY is not configured on this server");
    const res = await fetch(`${this.baseUrl}/customer`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${this.secretKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        email: params.email,
        first_name: params.firstName,
        last_name: params.lastName,
      }),
    });
    if (!res.ok) {
      throw new InternalError(
        "PAYSTACK_CUSTOMER_CREATE_FAILED",
        `Could not create the payment-link customer (HTTP ${res.status}).`,
      );
    }
    const json = (await res.json()) as PaystackCustomerResponse;
    if (!json.status) throw new InternalError("PAYSTACK_CUSTOMER_CREATE_FAILED", json.message);
    return json.data;
  }

  async createPaymentRequest(params: {
    customerCode: string;
    amount: number;
    description: string;
    splitCode: string;
    dueDate?: string;
    metadata: Record<string, unknown>;
  }): Promise<PaystackPaymentRequestData> {
    if (!this.secretKey) throw new Error("PAYSTACK_SECRET_KEY is not configured on this server");
    const res = await fetch(`${this.baseUrl}/paymentrequest`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${this.secretKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        customer: params.customerCode,
        amount: params.amount,
        description: params.description,
        currency: "NGN",
        send_notification: false,
        split_code: params.splitCode,
        ...(params.dueDate && { due_date: params.dueDate }),
        metadata: params.metadata,
      }),
    });
    if (!res.ok) {
      throw new InternalError(
        "PAYSTACK_PAYMENT_REQUEST_CREATE_FAILED",
        `Could not create the Paystack Payment Request (HTTP ${res.status}).`,
      );
    }
    const json = (await res.json()) as PaystackPaymentRequestResponse;
    if (!json.status) {
      throw new InternalError("PAYSTACK_PAYMENT_REQUEST_CREATE_FAILED", json.message);
    }
    return json.data;
  }

  async getPaymentRequest(code: string): Promise<PaystackPaymentRequestData> {
    if (!this.secretKey) throw new Error("PAYSTACK_SECRET_KEY is not configured on this server");
    const res = await fetch(`${this.baseUrl}/paymentrequest/${encodeURIComponent(code)}`, {
      headers: { Authorization: `Bearer ${this.secretKey}` },
      // C7: a hung GET must fail fast — the sweeper's GET-verify-before-POST
      // cannot stall the whole run on one link (cf. the push-notify send
      // loop). Same 15 s precedent as initialize/verifyTransaction.
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) {
      throw new InternalError(
        "PAYSTACK_PAYMENT_REQUEST_LOOKUP_FAILED",
        `Could not fetch the Paystack Payment Request (HTTP ${res.status}).`,
      );
    }
    const json = (await res.json()) as PaystackPaymentRequestResponse;
    if (!json.status) throw new InternalError("PAYSTACK_PAYMENT_REQUEST_LOOKUP_FAILED", json.message);
    return json.data;
  }

  async archivePaymentRequest(code: string): Promise<void> {
    if (!this.secretKey) throw new Error("PAYSTACK_SECRET_KEY is not configured on this server");
    const res = await fetch(`${this.baseUrl}/paymentrequest/archive/${encodeURIComponent(code)}`, {
      method: "POST",
      headers: { Authorization: `Bearer ${this.secretKey}` },
      // C7: same 15 s bound as getPaymentRequest above.
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) {
      throw new InternalError(
        "PAYSTACK_PAYMENT_REQUEST_ARCHIVE_FAILED",
        `Could not archive the Paystack Payment Request (HTTP ${res.status}).`,
      );
    }
  }

  // ─── Webhook signature verification (pure — no network) ───────────────────

  // Returns true if the HMAC-SHA512 of rawBody matches the header value.
  // Call this BEFORE parsing the body. Fails closed: missing key → false.
  verifyWebhookSignature(rawBody: Buffer, signature: string): boolean {
    const hmac = crypto
      .createHmac("sha512", this.secretKey)
      .update(rawBody)
      .digest("hex");
    // Constant-time comparison to prevent timing attacks.
    return crypto.timingSafeEqual(Buffer.from(hmac, "hex"), Buffer.from(signature, "hex"));
  }
}
