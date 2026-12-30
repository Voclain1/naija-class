import { describe, expect, it } from "vitest";

import { accountNumberError, bankAccountFormError, normalizeAccountNumber } from "./staff-bank-account";

// Fictional numbers only.
describe("staff bank account input", () => {
  it("accepts a plain 10-digit account number", () => {
    expect(accountNumberError("0123456789")).toBeNull();
  });

  it("strips spaces and hyphens copied from a bank app", () => {
    expect(normalizeAccountNumber("0123 456-789")).toBe("0123456789");
    expect(accountNumberError("0123 456 789")).toBeNull();
  });

  it("rejects short, long and non-digit account numbers", () => {
    expect(accountNumberError("012345678")).toMatch(/10 digits/);
    expect(accountNumberError("01234567890")).toMatch(/10 digits/);
    expect(accountNumberError("012345678a")).toMatch(/10 digits/);
    expect(accountNumberError("")).toMatch(/Enter/);
  });

  it("requires bank name and account name alongside the number", () => {
    expect(bankAccountFormError({ bankName: "", accountNumber: "0123456789", accountName: "Adaeze Okafor" }))
      .toMatch(/bank name/);
    expect(bankAccountFormError({ bankName: "GTBank", accountNumber: "0123456789", accountName: "" }))
      .toMatch(/name on the account/);
    expect(bankAccountFormError({ bankName: "GTBank", accountNumber: "0123 456 789", accountName: "Adaeze Okafor" }))
      .toBeNull();
  });
});
