import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { describe, expect, it } from "vitest";

// Where parents are told to pay is the one school setting that redirects money.
// Exactly two code paths may WRITE it, and both go through
// bank-transfers/bank-destination-change.ts (password re-check, checkout
// supersession, old → new audit):
//
//   - SchoolsService.patchMe            PATCH /schools/me
//   - BankTransferSettingsService       PUT /finance/bank-transfer/settings
//
// This spec scans the repository's source for any other writer of the three
// columns (Prisma writes, raw SQL, seeds, scripts) and fails if one appears, so
// a new feature cannot quietly add a path that skips the controls. Reads
// (selects) are fine. Migrations are history, not code paths.

const REPO = join(__dirname, "..", "..", "..", "..");
const ALLOWED = new Set([
  "apps/api/src/modules/schools/schools.service.ts",
  "apps/api/src/modules/bank-transfers/bank-transfer-settings.service.ts",
]);

// Writes a bank name, but to a DIFFERENT record: the Paystack payout request
// (docs/modules/school-bank-details.md §1: collection account ≠ payout account).
// Allowed only while the file never touches the school row itself.
//
// hr-payroll.service.ts (HR Phase 3, deliberate addition): writes bankName to
// the EMPLOYEE's pay profile (hr_employee_pay_profiles), never the school's
// collection destination. The employee is re-validated inside the caller's
// tenant (schoolId + employeeId) before the upsert, the route requires
// payroll.process (owner/admin/bursar; deputies hold none), every DTO masks
// the account number to ••••last4, the audit entry records only basicKobo +
// account last4, and the full number leaves only through the audited
// payroll.transfer bank-file export. The never-school-row test below pins
// that this file cannot redirect parent payments.
// staff-bank-account.service.ts (2026-12-30, deliberate addition): writes
// bankName to the STAFF MEMBER's payroll bank account (staff_bank_accounts),
// never the school's collection destination. Routes require
// payroll.transfer (owner/admin only; the bursar holds payroll.process and
// cannot reach them), every DTO masks the account number to ••••last4, the
// audit entry records only account last4 + verified flag, and a manually
// saved account cannot receive a Paystack transfer until verified.
const OTHER_RECORDS = new Set([
  "apps/api/src/modules/schools/paystack-setup.service.ts",
  "apps/api/src/modules/hr/hr-payroll.service.ts",
  "apps/api/src/modules/staff-bank-accounts/staff-bank-account.service.ts",
]);

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (["node_modules", "dist", ".next", "generated", "migrations", ".turbo", "coverage"].includes(name)) continue;
    const full = join(dir, name);
    const st = statSync(full);
    if (st.isDirectory()) walk(full, out);
    else if (/\.(ts|tsx|mjs|js|sql|sh|py)$/.test(name) && !/\.(spec|test)\.[tj]sx?$/.test(name)) out.push(full);
  }
  return out;
}

// A write: assigning a bank column in a data object / update, or SQL SET/INSERT.
const WRITE_PATTERNS = [
  /\bdata\.bank(Name|AccountName|AccountNumber)\s*=/,
  /\bbank(Name|AccountName|AccountNumber)\s*:\s*(input|next|data|body|dto|args)\b/,
  /\bSET\b[^;`'"]*\bbank_(name|account_name|account_number)\b/i,
  /\bINSERT\s+INTO\s+"?schools"?[^;]*\bbank_/i,
  /UPDATE\s+"?schools"?[^;]*\bbank_(name|account)/i,
];

describe("bank destination writers (2026-12-01 audit)", () => {
  it("only the two re-authenticated paths write the school's bank destination", () => {
    const roots = ["apps/api/src", "packages/db/src", "packages/db/prisma", "apps/web/src", "apps/portal/src", "apps/mobile/src", "scripts", "infra"].map((r) => join(REPO, r));
    const offenders: string[] = [];
    for (const root of roots) {
      let files: string[] = [];
      try {
        files = walk(root);
      } catch {
        continue;
      }
      for (const file of files) {
        const rel = relative(REPO, file).split(sep).join("/");
        if (ALLOWED.has(rel) || OTHER_RECORDS.has(rel)) continue;
        const text = readFileSync(file, "utf8");
        if (WRITE_PATTERNS.some((re) => re.test(text))) offenders.push(rel);
      }
    }
    expect(offenders, "a new writer of the bank destination must use bank-destination-change.ts and be added here deliberately").toEqual([]);
  });

  it("both allowed writers use the shared re-authentication and supersession helpers", () => {
    for (const rel of ALLOWED) {
      const text = readFileSync(join(REPO, rel), "utf8");
      expect(text, rel).toMatch(/assertReauthenticated/);
      expect(text, rel).toMatch(/supersedeOpenCheckouts/);
      expect(text, rel).toMatch(/destinationDiffers/);
    }
  });

  it("the files that write a bank name to another record never update the school row", () => {
    for (const rel of OTHER_RECORDS) {
      const text = readFileSync(join(REPO, rel), "utf8");
      expect(text, rel).not.toMatch(/\bschool\.(update|upsert|create)\b|UPDATE\s+"?schools"?/);
    }
  });

  it("the scan itself still recognises a writer (self-test)", () => {
    expect(WRITE_PATTERNS.some((re) => re.test("data.bankAccountNumber = input.bankAccountNumber;"))).toBe(true);
    expect(WRITE_PATTERNS.some((re) => re.test("await db.$executeRaw`UPDATE schools SET bank_account_number = ${x}`"))).toBe(true);
    expect(WRITE_PATTERNS.some((re) => re.test("select: { bankAccountNumber: true }"))).toBe(false);
  });
});
