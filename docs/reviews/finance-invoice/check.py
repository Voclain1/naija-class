"""Browser evidence for the running staff invoice, with non-mutating fictional API data."""
import argparse
import importlib.util
import json
from pathlib import Path
from urllib.parse import urlparse

from playwright.sync_api import expect, sync_playwright

source = Path(__file__).resolve().parents[1] / "finance-2.0/integrated/check.py"
spec = importlib.util.spec_from_file_location("fixture", source)
fixture = importlib.util.module_from_spec(spec)
spec.loader.exec_module(fixture)
BASE = "http://127.0.0.1:3001"
WIDTHS = (320, 360, 375, 390, 412, 430, 768, 1024, 1280, 1440)


def route_invoice(route, status, restricted):
    path = urlparse(route.request.url).path.split("/api/v1", 1)[-1]
    permissions = ["invoice.read"] if restricted else ["*"]
    if path == f"/invoices/{fixture.OPEN}":
        paid = {"PAID": 12500000, "PARTIALLY_PAID": 7500000}.get(status, 0)
        return route.fulfill(json={**fixture.INVOICE, "status": status, "totalPaid": paid,
                                  "classArmId": fixture.TERM, "kind": "SUPPLEMENTARY" if status == "OVERDUE" else "TERM"})
    if path == f"/academic-years/{fixture.YEAR}":
        return route.fulfill(json={"id": fixture.YEAR, "label": "2026/2027", **fixture.DATES})
    if path == "/class-arms":
        return route.fulfill(json=[{"id": fixture.TERM, "name": "JSS 2 · Emerald"}])
    if path == f"/payments/{fixture.PAID}/receipt":
        return route.fulfill(json={"url": f"{BASE}/fictional-receipt.pdf"})
    if path == "/payments":
        rows = [] if status not in ("PAID", "PARTIALLY_PAID") else [{
            "id": fixture.PAID, "status": "SUCCESS", "method": "BANK_TRANSFER",
            "amount": 7500000 if status == "PARTIALLY_PAID" else 12500000,
            "reference": "BANK-" + "LONGREFERENCE" * 6,
            "paidAt": fixture.STAMP, "createdAt": fixture.STAMP, "receiptUrl": "https://example.test/receipt.pdf",
            "receiptNumber": "VF-R-001",
        }]
        return route.fulfill(json={"data": rows, "total": len(rows), "page": 1, "limit": 50})
    if path.startswith("/payment-plans/invoice/") and status == "PARTIALLY_PAID":
        return route.fulfill(json={"id": fixture.ARREARS, "name": "School fee split", "installments": [
            {"id": fixture.ARREARS, "amount": 7500000,
             "dueDate": "2026-11-15", "outstanding": 0, "paid": True},
            {"id": fixture.PAID, "amount": 5000000, "dueDate": "2026-12-10", "outstanding": 5000000, "paid": False},
        ]})
    if path.endswith("/pending-counts"):
        return route.fulfill(json={"counts": {fixture.OPEN: int(status == "PARTIALLY_PAID")}})
    if path.endswith("/public-links"):
        return route.fulfill(json=[])
    return fixture.mock(route, permissions)


def run(output, before):
    output.mkdir(parents=True, exist_ok=True)
    results = []
    with sync_playwright() as playwright:
        browser = playwright.chromium.launch(executable_path="/usr/bin/chromium", args=["--no-sandbox"])
        for theme in ("light", "dark"):
            context = browser.new_context()
            context.add_init_script(f"localStorage.setItem('theme', '{theme}')")
            context.add_cookies([dict(name="sk_session", value="fictional-only", url=BASE)])
            context.route("**/api/auth/session", lambda route: route.fulfill(json={"authenticated": True}))
            status = "PARTIALLY_PAID"
            restricted = False
            context.route("**/api/v1/**", lambda route: route_invoice(route, status, restricted))
            page = context.new_page()
            page.goto(f"{BASE}/staff/finance/invoices/{fixture.OPEN}")
            expect(page.get_by_role("heading", name="Chidinma Adeleke", exact=False)).to_be_visible(timeout=90000)
            expect(page.get_by_text("School fee split")).to_be_visible()
            expect(page.get_by_text("1 bank transfer awaiting verification")).to_be_visible()
            page.evaluate("document.fonts.ready")
            if not before:
                expect(page.get_by_text("JSS 2 · Emerald", exact=False)).to_be_visible()
                expect(page.get_by_text("2026/2027", exact=False)).to_be_visible()
            for width in ((390, 1440) if before else WIDTHS):
                page.set_viewport_size({"width": width, "height": 950})
                if not before:
                    expect(page.get_by_role("navigation", name="Invoice sections")).to_be_visible()
                    expect(page.get_by_text("Outstanding balance", exact=True)).to_be_visible()
                    dimensions = page.evaluate("""() => ({
                      viewport: document.documentElement.clientWidth, scroll: document.documentElement.scrollWidth
                    })""")
                    assert dimensions["scroll"] <= dimensions["viewport"] + 1, (theme, width, dimensions)
                    results.append({"theme": theme, "width": width, **dimensions})
                if width in (390, 1440):
                    page.screenshot(path=output / f"{theme}-{width}.png", full_page=True)
            if not before:
                page.set_viewport_size({"width": 390, "height": 950})
                page.get_by_role("link", name="Record this payment").click()
                expect(page.locator("#record-payment")).to_be_visible()
                page.evaluate("window.print = () => { window.testPrinted = true }")
                page.get_by_role("button", name="Print invoice").click()
                assert page.evaluate("window.testPrinted === true")
                context.route("**/fictional-receipt.pdf", lambda route: route.fulfill(body="Fictional receipt"))
                with page.expect_popup() as popup:
                    page.get_by_role("button", name="View receipt", exact=True).click()
                popup.value.wait_for_url("**/fictional-receipt.pdf")
                popup.value.close()
                page.get_by_role("button", name="Reverse", exact=True).click()
                expect(page.get_by_role("dialog", name="Reverse payment")).to_be_visible()
                page.get_by_role("dialog", name="Reverse payment").screenshot(path=output / f"{theme}-reverse-dialog.png")
                page.keyboard.press("Escape")
                page.get_by_role("link", name="Send payment reminder").click()
                expect(page.get_by_text("Showing the student from this invoice.")).to_be_visible()
                expect(page.get_by_label("Term", exact=True)).to_have_value(fixture.TERM)
                page.goto(f"{BASE}/staff/finance/invoices/{fixture.OPEN}#payment-history")
                page.reload()
                expect(page.locator("#payment-history")).to_be_focused()
                for status, label in [("PAID", "Paid"), ("ISSUED", "Issued"), ("OVERDUE", "Overdue"), ("CANCELLED", "Cancelled")]:
                    page.goto(f"{BASE}/staff/finance/invoices/{fixture.OPEN}")
                    expect(page.locator("[data-invoice-status]")).to_have_text(label)
                    if status == "ISSUED":
                        page.get_by_role("button", name="Custom amounts").click()
                        expect(page.get_by_role("button", name="Custom amounts")).to_have_attribute("aria-pressed", "true")
                        page.get_by_role("group", name="Installment amount mode").screenshot(path=output / f"{theme}-plan-editor.png")
                        page.get_by_role("button", name="Cancel invoice…", exact=True).click()
                        expect(page.get_by_role("dialog", name="Cancel this invoice?")).to_be_visible()
                        page.get_by_role("dialog", name="Cancel this invoice?").screenshot(path=output / f"{theme}-cancel-dialog.png")
                        page.keyboard.press("Escape")
                    page.screenshot(path=output / f"{theme}-{status.lower()}.png", full_page=True)
                    if status == "OVERDUE":
                        expect(page.get_by_role("heading", name="Supplementary invoice")).to_be_visible()
                restricted = True
                status = "ISSUED"
                page.reload()
                expect(page.locator("[data-invoice-status]")).to_have_text("Issued")
                expect(page.get_by_role("link", name="Record this payment")).to_have_count(0)
            context.close()
        browser.close()
    (output / "results.json").write_text(json.dumps(results, indent=2))


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("output", type=Path)
    parser.add_argument("--before", action="store_true")
    args = parser.parse_args()
    run(args.output, args.before)
