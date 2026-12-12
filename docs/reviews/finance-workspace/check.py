"""Exercise staff Finance layouts against a local app with fictional API fixtures."""
import argparse
import importlib.util
import json
from pathlib import Path
from urllib.parse import urlparse

from playwright.sync_api import expect, sync_playwright

FIXTURE_PATH = Path(__file__).resolve().parents[1] / "finance-2.0/integrated/check.py"
spec = importlib.util.spec_from_file_location("finance_fixture", FIXTURE_PATH)
fixture = importlib.util.module_from_spec(spec)
spec.loader.exec_module(fixture)

WIDTHS = (320, 360, 375, 390, 412, 430, 768, 1024, 1280, 1440)
ROUTES = {
    "overview": "finance/dashboard",
    "register": "finance/invoices",
    "invoice": f"finance/invoices/{fixture.OPEN}",
    "debtors": "finance/debtors",
    "verification": "finance/bank-transfers",
    "fees": "finance/fees",
    "charges": "finance/charges",
    "discounts": "finance/discounts",
    "expenses": "finance/expenses",
    "payroll": "finance/payroll",
    "record": "finance/payments/record",
    "reminders": "finance/reminders",
    "settings": "settings/finance/payments",
}

def mock(route, state):
    path = urlparse(route.request.url).path.split("/api/v1", 1)[-1]
    assert route.request.method in ("GET", "OPTIONS"), route.request.method
    if path == f"/invoices/{fixture.OPEN}":
        if state == "error":
            return route.fulfill(status=503, json={"message": "Fictional invoice failure"})
        if state == "issued":
            return route.fulfill(json={**fixture.INVOICE, "status": "ISSUED", "totalPaid": 0})
        if state == "archived":
            return route.fulfill(json={**fixture.INVOICE, "status": "CANCELLED", "archivedAt": fixture.STAMP})
    if path.endswith("/public-links"):
        return route.fulfill(json=[])
    if path.endswith("/installment-requests"):
        return route.fulfill(json=[])
    return fixture.mock(route, ["*"])

def run(base, output, before):
    assert urlparse(base).hostname in ("localhost", "127.0.0.1")
    output.mkdir(parents=True, exist_ok=True)
    results = []
    with sync_playwright() as playwright:
        browser = playwright.chromium.launch(executable_path="/usr/bin/chromium", args=["--no-sandbox"])
        for theme in ("light", "dark"):
            context = browser.new_context(color_scheme=theme, viewport={"width": 390, "height": 920})
            context.add_init_script(f"localStorage.setItem('theme', '{theme}')")
            context.add_cookies([dict(name="sk_session", value="fictional-only", url=base)])
            context.route("**/api/auth/session", lambda request: request.fulfill(json={"authenticated": True}))
            state = "partial"
            context.route("**/api/v1/**", lambda route: mock(route, state))
            page = context.new_page()
            page.set_default_navigation_timeout(120_000)
            for label, path in ROUTES.items():
                if before and label not in ("overview", "invoice"):
                    continue
                page.goto(f"{base}/staff/{path}", wait_until="domcontentloaded")
                if label == "invoice":
                    expect(page.get_by_role("heading", name="Chidinma Adeleke", exact=False)).to_be_visible(timeout=60_000)
                    if not before:
                        expect(page.get_by_role("navigation", name="Invoice sections")).to_be_visible()
                        expect(page.get_by_role("link", name="Record this payment")).to_be_visible()
                        for fragment in ("invoice-statement", "payment-history", "invoice-installments", "invoice-administration"):
                            expect(page.locator(f"#{fragment}")).to_have_count(1)
                elif label == "overview":
                    expect(page.get_by_role("img", name="Revenue trajectory:", exact=False)).to_be_visible(timeout=60_000)
                else:
                    expect(page.locator("main h1").first).to_be_visible(timeout=60_000)
                page.evaluate("Promise.race([document.fonts.ready, new Promise(resolve => setTimeout(resolve, 1500))])")
                for width in ((390, 1440) if before else WIDTHS):
                    page.set_viewport_size({"width": width, "height": 920})
                    measured = page.evaluate("""() => ({
                        client: document.documentElement.clientWidth,
                        scroll: document.documentElement.scrollWidth,
                        heading: document.querySelector('main h1')?.textContent?.trim(),
                    })""")
                    results.append({"route": label, "theme": theme, "width": width, **measured})
                    if label in ("overview", "invoice") and width in (390, 1440):
                        page.screenshot(path=output / f"{label}-{theme}-{width}.png")
                print(f"{theme}: {label} measured", flush=True)
                if label == "overview" and not before:
                    chart = page.get_by_role("img", name="Revenue trajectory:", exact=False)
                    chart.hover()
                    expect(page.get_by_role("tooltip")).to_be_visible()
            if not before:
                state = "issued"
                page.set_viewport_size({"width": 320, "height": 480})
                page.goto(f"{base}/staff/{ROUTES['invoice']}")
                page.get_by_role("button", name="Cancel invoice…", exact=True).click()
                dialog = page.get_by_role("dialog", name="Cancel this invoice?")
                expect(dialog).to_be_visible()
                bounds = dialog.bounding_box()
                assert bounds and bounds["x"] >= 0 and bounds["y"] >= 0
                assert bounds["x"] + bounds["width"] <= 321 and bounds["y"] + bounds["height"] <= 481
                dialog.screenshot(path=output / f"cancel-dialog-{theme}-320.png")
                page.keyboard.press("Escape")
                expect(dialog).to_have_count(0)
                state = "archived"
                page.reload()
                expect(page.get_by_text("Archived", exact=True)).to_be_visible()
                expect(page.get_by_role("link", name="Record this payment")).to_have_count(0)
                state = "error"
                page.reload()
                expect(page.get_by_text("Could not load invoice", exact=True)).to_be_visible()
                expect(page.get_by_role("button", name="Retry")).to_be_visible()
            context.close()
        browser.close()
    (output / "boundaries.json").write_text(json.dumps(results, indent=2) + "\n")
    overflow = [row for row in results if row["scroll"] > row["client"] + 1]
    print(f"{len(results)} viewport checks, {len(overflow)} with page overflow")
    if not before:
        assert not overflow, overflow

if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("output", type=Path)
    parser.add_argument("--base", default="http://127.0.0.1:53001")
    parser.add_argument("--before", action="store_true")
    args = parser.parse_args()
    run(args.base, args.output, args.before)
