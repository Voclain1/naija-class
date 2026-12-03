"""Exercise the running staff app with fictional API fixtures.

Run from an isolated web server with NEXT_PUBLIC_API_URL pointing to localhost.
No test requests write data or leave the loopback environment.
"""
import argparse
import re
from pathlib import Path
from urllib.parse import parse_qs, urlparse

from playwright.sync_api import expect, sync_playwright

YEAR = "10000000-0000-4000-8000-000000000001"
TERM = "10000000-0000-4000-8000-000000000002"
OPEN = "10000000-0000-4000-8000-000000000003"
PAID = "10000000-0000-4000-8000-000000000004"
ARREARS = "10000000-0000-4000-8000-000000000005"
STUDENT = "10000000-0000-4000-8000-000000000006"
DATES = dict(startDate="2026-09-07", endDate="2026-12-18", isCurrent=True)
PERMISSIONS = [
    "finance.dashboard.read", "invoice.read", "payment.read", "payment.record",
    "fee-category.read", "finance.debtors.read", "charge.read", "expense.read",
]
WIDTHS = (320, 360, 390, 430, 768, 1024, 1280, 1440)


def invoice(id_, status, balance, year="2026/2027"):
    return dict(invoiceId=id_, status=status, balanceKobo=balance, supplementary=id_ == PAID,
                termName="First term", academicYearLabel=year, totalDueKobo=12500000,
                totalPaidKobo=12500000-balance, dueDate="2026-11-15",
                pendingBankTransferClaims=int(id_ == OPEN))


STAMP = "2026-11-15T08:00:00Z"
INVOICE = dict(id=OPEN, schoolId=YEAR, studentId=STUDENT, studentName="Chidinma Adeleke",
               admissionNumber="VF-0241", termId=TERM, academicYearId=YEAR, classArmId=None,
               status="PARTIALLY_PAID", sequence=0, kind="TERM", totalAmount=12500000, totalDue=12500000,
               totalPaid=7500000, totalDiscount=0, dueDate="2026-11-15", issuedAt=STAMP,
               issuedByName="Amaka Okoro", createdAt=STAMP, updatedAt=STAMP,
               items=[dict(categoryName="Tuition", feeName="School fees", amount=12500000,
                           netAmount=12500000, discountsApplied=[])])
CLAIM = dict(id=ARREARS, invoiceId=OPEN, installmentId=None, status="PENDING",
             studentName="Chidinma Adeleke", admissionNumber="VF-0241", claimedKobo=5000000,
             invoiceBalanceKobo=5000000, targetBalanceKobo=5000000, invoiceStatus="PARTIALLY_PAID",
             referenceCode="VF-TRANSFER", bankReference="VF-BANK",
             payerName="Fictional Parent", submittedAt=STAMP, transferredAt=STAMP,
             hasProof=True, proofStatus="QUARANTINED", possibleDuplicate=True, decision=None,
             destination=dict(bankName="Fixture Bank", accountName="Fictional School", accountNumber="0000000000"))


def mock(route, permissions):
    assert route.request.method in ("GET", "OPTIONS"), route.request.method
    url = urlparse(route.request.url)
    path = url.path.split("/api/v1", 1)[-1]
    school = dict(id=YEAR, name="Virgo Fidelis · Fictional", status="ACTIVE", onboardingStep=5)
    if path == "/auth/me":
        body = dict(school=school, permissions=permissions,
                    user=dict(id=STUDENT, firstName="Amaka", lastName="Okoro",
                              email="fictional@example.test", tourCompletedAt="2026-11-30T10:00:00Z"),
                    roles=[dict(key="bursar", name="Bursar", permissions=permissions)])
    elif path == "/schools/me":
        body = school
    elif path == "/academic-years":
        body = [dict(id=YEAR, label="2026/2027", **DATES)]
    elif path.endswith("/terms"):
        body = [dict(id=TERM, academicYearId=YEAR, name="First term", **DATES)]
    elif path == "/finance/dashboard":
        body = dict(termId=TERM, termName="First term", totalInvoiced=842000000,
                    totalCollected=638500000, collectionRatePercent=76, outstandingBalance=203500000,
                    debtorCount=14, totalExpenses=182000000, netPosition=456500000,
                    pendingBankTransfers=dict(pendingCount=1, href="/finance/bank-transfers"))
    elif path == "/finance/revenue-trajectory":
        body = dict(termId=TERM, termName="First term", termStartDate=DATES["startDate"],
                    termEndDate=DATES["endDate"], asOf=STAMP, totalInvoiced=842000000,
                    totalCollected=638500000, unappliedCashCollected=4500000, grossCashCollected=643000000,
                    buckets=[dict(weekStart=f"2026-09-{day:02}", kind="IN_TERM", label=f"Week {i+1}",
                                  invoiced=842000000, collected=value, isFuture=False)
                             for i, (day, value) in enumerate([(7, 65000000), (14, 240000000), (21, 638500000)])])
    elif path == f"/invoices/{OPEN}":
        body = INVOICE
    elif path in ("/invoices", "/payments"):
        body = dict(data=[INVOICE] if path == "/invoices" else [], total=1 if path == "/invoices" else 0, page=1, limit=50)
    elif path.endswith("/payment-link"):
        body = {"state": "NOT_CREATED"}
    elif path.startswith("/payment-plans/invoice/"):
        body = None
    elif path.startswith("/students/"):
        body = dict(id=STUDENT, firstName="Chidinma", lastName="Adeleke", admissionNumber="VF-0241")
    elif path in ("/class-arms", "/class-levels", "/class-levels/tree"):
        body = []
    elif path == "/finance/debtors":
        body = [dict(invoiceId=OPEN, studentId=STUDENT, studentName="Chidinma Adeleke",
                     admissionNumber="VF-0241", classArm="JSS 2A", classLevel="JSS 2",
                     status="OVERDUE", totalDue=12500000, totalPaid=7500000, balance=5000000,
                     dueDate="2026-11-15", hasPaymentPlan=False, supplementary=False, risk={"level": "MEDIUM", "reasons": []})]
    elif path.endswith("/pending-counts"):
        body = dict(counts={OPEN: 1})
    elif path.endswith("/bank-transfers/summary"):
        body = dict(pendingCount=1)
    elif path == f"/finance/bank-transfers/{ARREARS}":
        body = CLAIM
    elif path == "/finance/collection-by-level":
        body = dict(termId=TERM, termName="First term", groups=[
            dict(groupId=YEAR, label="Primary", billed=442000000, collected=350500000, percent=79),
            dict(groupId=TERM, label="Junior Secondary", billed=400000000, collected=288000000, percent=72),
        ])
    elif path == "/finance/student-balances":
        students = [
            dict(studentId=STUDENT, name="Chidinma Adeleke", admissionNumber="VF-0241", className="JSS 2A",
                 currentTermState="PARTIAL", currentInvoices=[invoice(OPEN, "PARTIALLY_PAID", 5000000),
                 invoice(PAID, "PAID", 0)], arrears=[invoice(ARREARS, "OVERDUE", 2500000, "2025/2026")],
                 outstandingKobo=7500000, hasOpenInvoices=True),
            dict(studentId=PAID, name="Zainab Musa", admissionNumber="VF-0283", className="JSS 1B",
                 currentTermState="NO_INVOICE", currentInvoices=[], arrears=[], outstandingKobo=0, hasOpenInvoices=False),
        ]
        query = parse_qs(url.query)["q"][0].lower()
        results = [student for student in students if query in (student["name"] + " " + student["admissionNumber"]).lower()]
        body = dict(data=results, total=len(results), page=1, limit=10)
    elif path == "/finance/bank-transfers":
        body = dict(data=[CLAIM], total=1, page=1, limit=25)
    else:
        return route.fulfill(status=404, json={"message": "No fixture for this endpoint"})
    return route.fulfill(json=body)


def run(base, output, theme):
    with sync_playwright() as playwright:
        browser = playwright.chromium.launch(executable_path="/usr/bin/chromium", args=["--no-sandbox"])
        context = browser.new_context()
        context.add_init_script(f"localStorage.setItem('theme', '{theme}')")
        context.add_cookies([dict(name="sk_session", value="fictional-only", url=base)])
        context.route("**/api/auth/session", lambda route: route.fulfill(json={"authenticated": True}))
        context.route("**/api/v1/**", lambda route: mock(route, PERMISSIONS))
        page = context.new_page()
        page.set_default_timeout(35000)
        page.goto(base + "/staff/finance/dashboard")
        search = page.get_by_role("searchbox", name="Student name or admission number")
        expect(search).to_be_visible()
        search.fill("VF-0283")
        expect(page.get_by_text("Zainab Musa")).to_be_visible()
        expect(page.get_by_text("No current-term invoice.")).to_be_visible()
        search.fill("Adeleke")
        expect(page.get_by_text("Chidinma Adeleke")).to_be_visible()
        expect(page.get_by_role("heading", name="Earlier outstanding invoices")).to_be_visible()
        expect(page.locator('[data-finance-balance="paid"]')).to_have_text("Paid")
        expect(page.locator('a[href$="#record-payment"]')).to_have_count(2)
        expect(page.locator('a[href$="#payment-history"]')).to_have_count(3)
        expect(page.get_by_text("Total collected", exact=True)).to_be_visible()
        output.mkdir(exist_ok=True, parents=True)
        for width in WIDTHS:
            page.set_viewport_size(dict(width=width, height=950))
            nav = page.get_by_role("navigation", name="Finance sections")
            errors = nav.locator("a, button").evaluate_all("""nodes => nodes.flatMap(node => {
              const box = node.getBoundingClientRect();
              const range = document.createRange();
              range.selectNodeContents(node);
              return box.right > innerWidth + 1 || box.left < -1 || [...range.getClientRects()].some(
                rect => rect.left < box.left - 1 || rect.right > box.right + 1
              ) ? [node.textContent.trim()] : [];
            })""")
            assert not errors, (width, errors)
            assert page.evaluate("document.documentElement.scrollWidth <= innerWidth + 1"), width
            if width in (390, 1440):
                page.screenshot(path=output / f"overview-{width}.png", full_page=True)
        for width in (390, 1440):
            page.set_viewport_size(dict(width=width, height=950))
            for name, route, heading in (
                ("invoices", "invoices", "Invoices"),
                ("invoice", f"invoices/{OPEN}", "Chidinma Adeleke"),
                ("debtors", "debtors", "Debtor list"),
                ("verification", "bank-transfers", "Payment verification"),
            ):
                page.goto(base + "/staff/finance/" + route)
                expect(page.get_by_role("heading", name=re.compile("^" + heading))).to_be_visible()
                if name == "verification":
                    page.get_by_role("button", name=re.compile("Chidinma Adeleke")).click()
                    expect(page.get_by_role("heading", name=re.compile("^Chidinma Adeleke"))).to_be_visible()
                    if width == 390:
                        expect(page.get_by_role("button", name="Back to transfer queue")).to_be_visible()
                        expect(page.get_by_role("region", name="Transfer queue")).to_be_hidden()
                elif name == "invoice":
                    expect(page.get_by_text("1 bank transfer awaiting verification")).to_be_visible()
                    expect(page.get_by_text("Outstanding balance", exact=True)).to_be_visible()
                else:
                    if name == "invoices":
                        page.get_by_role("tab", name="Invoice list").click()
                    expect(page.get_by_text("Chidinma Adeleke", exact=True)).to_be_visible()
                page.screenshot(path=output / f"{name}-{width}.png", full_page=True)
        page.goto(base + f"/staff/finance/invoices/{OPEN}#record-payment")
        expect(page.locator("#record-payment")).to_be_focused()
        page.goto(base + f"/staff/finance/invoices/{OPEN}?view=1#payment-history")
        expect(page.locator("#payment-history")).to_be_focused()
        page.goto(base + "/staff/finance/dashboard")
        context.unroute("**/api/v1/**")
        context.route("**/api/v1/**", lambda route: mock(route, [p for p in PERMISSIONS if p != "payment.record"]))
        page.reload()
        expect(page.get_by_role("navigation", name="Finance sections").get_by_text("More finance")).to_be_visible()
        search.fill("VF-0241")
        expect(page.get_by_text("Chidinma Adeleke")).to_be_visible()
        expect(page.get_by_role("link", name="Record payment", exact=True)).to_have_count(0)
        expect(page.get_by_role("link", name="Payment history", exact=True)).to_have_count(3)
        browser.close()
    print("Integrated application: student search, read-only roles, eight responsive widths PASS")


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--url", default="http://127.0.0.1:3001")
    parser.add_argument("--output", type=Path, default=Path("/dev/shm/finance-integrated"))
    parser.add_argument("--theme", choices=("light", "dark"), default="light")
    args = parser.parse_args()
    if not re.match(r"^http://127\.0\.0\.1:\d+$", args.url):
        parser.error("The fixture requires a loopback app URL")
    run(args.url, args.output, args.theme)
