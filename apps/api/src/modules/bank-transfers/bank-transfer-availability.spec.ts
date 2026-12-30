import { describe, expect, it } from "vitest";

import type { FeatureSwitchesService } from "../../common/features/feature-switches.service.js";
import { evaluateAvailability, type SchoolTransferRow } from "./bank-transfer-availability.js";

const features = (disabled = false) =>
  ({ isPlatformDisabled: () => disabled }) as unknown as FeatureSwitchesService;

const school = (over: Partial<SchoolTransferRow> = {}): SchoolTransferRow => ({
  featureSwitches: {},
  directBankTransferEnabled: false,
  bankDetailsEnabled: false,
  bankName: "Zenith Bank",
  bankAccountName: "Bright Future Academy",
  bankAccountNumber: "0123456789",
  ...over,
});

describe("direct bank transfer availability (no Paystack needed)", () => {
  it("bank details shown to parents is enough — no rollout flip, no second toggle", () => {
    const a = evaluateAvailability(features(), school({ bankDetailsEnabled: true }));
    expect(a.reason).toBeNull();
    expect(a.destination).toEqual({
      bankName: "Zenith Bank",
      accountName: "Bright Future Academy",
      accountNumber: "0123456789",
    });
  });

  it("the direct-transfer toggle alone also works", () => {
    expect(evaluateAvailability(features(), school({ directBankTransferEnabled: true })).reason).toBeNull();
  });

  it("details saved but not shown to parents stays off", () => {
    expect(evaluateAvailability(features(), school()).reason).toBe("SCHOOL_NOT_OPTED_IN");
  });

  it("incomplete details stay off", () => {
    expect(
      evaluateAvailability(features(), school({ bankDetailsEnabled: true, bankAccountNumber: null })).reason,
    ).toBe("BANK_DETAILS_INCOMPLETE");
  });

  it("platform kill switch still wins", () => {
    expect(evaluateAvailability(features(true), school({ bankDetailsEnabled: true })).reason).toBe("FEATURE_OFF");
  });
});
