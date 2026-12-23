import { describe, expect, it } from "vitest";

import {
  PAYMENT_PREFERENCE_LABELS,
  signedKoboLabel,
  studentCreditActions,
  studentCreditEntryLabel,
  studentCreditKindLabel,
  studentCreditReachable,
  studentCreditReference,
} from "./student-credit";

describe("studentCreditReachable", () => {
  it("is reachable while the switch is on", () => {
    expect(studentCreditReachable({ enabled: true, hasCreditEntries: false })).toBe(true);
  });

  it("stays reachable flag-off only while credit entries exist (never strand credit)", () => {
    expect(studentCreditReachable({ enabled: false, hasCreditEntries: true })).toBe(true);
    expect(studentCreditReachable({ enabled: false, hasCreditEntries: false })).toBe(false);
  });

  it("is hidden before config loads or when config failed", () => {
    expect(studentCreditReachable(null)).toBe(false);
    expect(studentCreditReachable(undefined)).toBe(false);
  });
});

describe("studentCreditActions", () => {
  it("bursar default: grant/apply and adjust while on; refund/reverse also flag-off", () => {
    expect(studentCreditActions({ enabled: true, canRecord: true, canAdjust: true })).toEqual({
      canGrantOrApply: true,
      canAdjustWhileOn: true,
      canRefundOrReverse: true,
      canConfigure: true,
    });
    expect(studentCreditActions({ enabled: false, canRecord: true, canAdjust: true })).toEqual({
      canGrantOrApply: false,
      canAdjustWhileOn: false,
      canRefundOrReverse: true,
      canConfigure: true,
    });
  });

  it("adjust switched off by admin: grant/apply remain, adjust forms hidden", () => {
    const actions = studentCreditActions({ enabled: true, canRecord: true, canAdjust: false });
    expect(actions.canGrantOrApply).toBe(true);
    expect(actions.canAdjustWhileOn).toBe(false);
    expect(actions.canRefundOrReverse).toBe(false);
    expect(actions.canConfigure).toBe(false);
  });

  it("read-only viewer gets no mutation actions", () => {
    expect(studentCreditActions({ enabled: true, canRecord: false, canAdjust: false })).toEqual({
      canGrantOrApply: false,
      canAdjustWhileOn: false,
      canRefundOrReverse: false,
      canConfigure: false,
    });
  });
});

describe("payment preference labels", () => {
  it("names all three choices in plain language", () => {
    expect(PAYMENT_PREFERENCE_LABELS).toEqual({
      INVOICE_FIRST: "Invoice first",
      WALLET_FIRST: "Wallet first",
      PARENT_CHOOSES: "Parent chooses",
    });
  });
});

describe("labels and references", () => {
  it("labels every ledger kind in plain language", () => {
    for (const kind of [
      "GRANT", "APPLY", "REVERSE_GRANT", "REVERSE_APPLY", "REFUND_OUT",
      "WRONG_ACCOUNT_OUT", "WRONG_ACCOUNT_IN", "MANUAL_GRANT", "MANUAL_ADJUST",
    ]) {
      expect(studentCreditKindLabel(kind)).not.toBe("Credit entry");
    }
    expect(studentCreditKindLabel("SOMETHING_NEW")).toBe("Credit entry");
  });

  it("signs amounts for display without touching the value", () => {
    const fmt = (kobo: number) => `NGN${kobo}`;
    expect(signedKoboLabel(500, fmt)).toBe("+NGN500");
    expect(signedKoboLabel(-500, fmt)).toBe("−NGN500");
  });

  it("generates distinct idempotency references per action", () => {
    const a = studentCreditReference("apply");
    const b = studentCreditReference("apply");
    expect(a).toMatch(/^ui-apply:/);
    expect(a).not.toBe(b);
    expect(a.length).toBeLessThanOrEqual(200);
  });
});

describe("studentCreditEntryLabel", () => {
  it("labels a parent wallet top-up distinctly from an overpayment grant", () => {
    expect(studentCreditEntryLabel({ kind: "GRANT", reference: "wallet-topup:abc" }))
      .toBe("Parent wallet top-up");
    expect(studentCreditEntryLabel({ kind: "GRANT", reference: "credit-grant:abc" }))
      .toBe("Overpayment held as credit");
    expect(studentCreditEntryLabel({ kind: "APPLY", reference: "wallet-topup:abc" }))
      .toBe("Applied to an invoice");
  });
});
