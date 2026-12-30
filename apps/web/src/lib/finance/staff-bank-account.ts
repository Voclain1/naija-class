// Staff bank account input rules (2026-12-30), shared by the staff-page
// form and its spec. Nigerian account numbers (NUBAN) are exactly 10
// digits; spaces/hyphens copied from a bank app are stripped, not rejected.
export function normalizeAccountNumber(input: string): string {
  return input.replace(/[\s-]/g, "");
}

export function accountNumberError(input: string): string | null {
  const digits = normalizeAccountNumber(input.trim());
  if (digits === "") return "Enter the account number.";
  if (!/^\d{10}$/.test(digits)) {
    return "The account number must be exactly 10 digits, like 0123456789.";
  }
  return null;
}

export function bankAccountFormError(form: {
  bankName: string;
  accountNumber: string;
  accountName: string;
}): string | null {
  if (form.bankName.trim().length < 2) return "Enter the bank name, like GTBank or Access Bank.";
  const accountError = accountNumberError(form.accountNumber);
  if (accountError) return accountError;
  if (form.accountName.trim().length < 2) return "Enter the name on the account, exactly as the bank has it.";
  return null;
}
