import { test, expect } from "@playwright/test";
import { loginAsAdmin } from "../fixtures/session.js";
import { setSchoolPlan } from "../fixtures/db.js";
import { uniqueSuffix } from "../fixtures/unique.js";

// HR Phase 3 connected payroll: profile -> draft run -> submit -> solo
// owner/admin self-approve with password -> bank + remittance exports.
// Fictional data only.
test("hr payroll run maker-checker exports", async ({ browser }) => {
  const { context, page, api, schoolId } = await loginAsAdmin(browser);
  const suffix = uniqueSuffix();
  try {
    await setSchoolPlan(schoolId, "STARTER");

    const employeeRes = await api.post("hr/employees", {
      data: {
        firstName: "Adaeze", lastName: `Okafor${suffix}`, jobTitle: "Class Teacher",
        startDate: "2026-09-01", status: "ACTIVE",
        email: `adaeze-payroll${suffix}@example.test`,
      },
    });
    expect(employeeRes.ok(), await employeeRes.text()).toBe(true);
    const employee = await employeeRes.json();

    const profileRes = await api.put(`hr/payroll/profiles/${employee.id}`, {
      data: {
        basicKobo: 20_000_000, bankName: "GTBank", bankCode: "058",
        accountNumber: "0123456789", accountName: `Adaeze Okafor${suffix}`,
      },
    });
    expect(profileRes.ok(), await profileRes.text()).toBe(true);
    const profile = await profileRes.json();
    expect(profile.accountNumberMasked).toBe("••••6789");
    expect(JSON.stringify(profile)).not.toContain("0123456789");

    const runRes = await api.post("hr/payroll/runs", {
      data: { period: "2026-12", idempotencyKey: `e2e-payroll-${suffix}` },
    });
    expect(runRes.ok(), await runRes.text()).toBe(true);
    const run = await runRes.json();
    expect(run.status).toBe("DRAFT");
    expect(run.lines).toHaveLength(1);
    expect(run.lines[0].netKobo).toBeGreaterThan(0);
    expect(run.totalNetKobo).toBe(run.lines[0].netKobo);

    // Idempotent replay returns the same run, not a duplicate.
    const replay = await (await api.post("hr/payroll/runs", {
      data: { period: "2026-12", idempotencyKey: `e2e-payroll-${suffix}` },
    })).json();
    expect(replay.id).toBe(run.id);

    const submitRes = await api.post(`hr/payroll/runs/${run.id}/submit`, { data: {} });
    expect(submitRes.ok(), await submitRes.text()).toBe(true);

    // Solo maker: approval without password is refused, with password works.
    const noPassword = await api.post(`hr/payroll/runs/${run.id}/approve`, {
      data: { confirmed: true },
    });
    expect(noPassword.ok()).toBe(false);
    const approveRes = await api.post(`hr/payroll/runs/${run.id}/approve`, {
      data: { confirmed: true, currentPassword: "Password1!" },
    });
    expect(approveRes.ok(), await approveRes.text()).toBe(true);
    expect((await approveRes.json()).status).toBe("APPROVED");

    // Approved runs are immutable.
    const regen = await api.post(`hr/payroll/runs/${run.id}/regenerate`, { data: {} });
    expect(regen.ok()).toBe(false);

    const bank = await (await api.get(`hr/payroll/runs/${run.id}/export/bank?format=generic`)).json();
    expect(bank.csv).toContain("0123456789");
    expect(bank.csv).toContain("Salary 2026-12");
    const remittance = await (await api.get(`hr/payroll/runs/${run.id}/export/remittance`)).json();
    expect(remittance.csv).toContain("TOTAL");

    await page.goto("/hr");
    await expect(page.getByRole("heading", { name: "HR", exact: true })).toBeVisible();
    await expect(page.getByText(/Monthly payroll/i).first()).toBeVisible();
  } finally {
    await context.close();
  }
});
