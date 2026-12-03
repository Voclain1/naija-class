"""Capture and check the static prototype with Playwright and local Chromium."""

import argparse
import json
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from threading import Thread
from pathlib import Path

from playwright.sync_api import expect, sync_playwright

ROOT = Path(__file__).resolve().parent
VIEWS = {
    "overview": "overview",
    "invoices": "invoices",
    "invoice": "invoice/INV-2026-0142",
    "debtors": "debtors",
    "verification": "verification/VF-T0142",
}
WIDTHS = (320, 360, 390, 430, 768, 1024, 1280, 1440)


def check_layout(page, width, name):
    assert page.evaluate("document.documentElement.scrollWidth === innerWidth"), (width, name)
    offenders = page.locator("button, a[href], input, select, summary").evaluate_all(
        """elements => elements.filter(e => {
          const r = e.getBoundingClientRect();
          if (r.width <= 1 || r.height <= 1) return false;
          if (r.left < -1 || r.right > innerWidth + 1) return true;
          if (e instanceof HTMLSelectElement) {
            const style = getComputedStyle(e);
            const canvas = document.createElement("canvas").getContext("2d");
            canvas.font = [style.fontWeight, style.fontSize, style.fontFamily].join(" ");
            const textWidth = canvas.measureText(e.selectedOptions[0]?.text ?? "").width;
            return textWidth > e.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight) - 18;
          }
          if (e.matches("button, a, summary")) {
            const range = document.createRange();
            for (const node of e.childNodes) {
              if (node.nodeType !== Node.TEXT_NODE || !node.textContent.trim()) continue;
              range.selectNodeContents(node);
              if ([...range.getClientRects()].some(t => t.left < r.left - 1 || t.right > r.right + 1 || t.bottom > r.bottom + 1)) return true;
            }
          }
          return e.scrollWidth > e.clientWidth + 1 && e.matches("button, summary");
        }).map(e => e.textContent.trim() || e.id)"""
    )
    assert not offenders, (width, name, offenders)


def functional_checks(page, url):
    page.set_viewport_size({"width": 1440, "height": 1000})
    page.goto(f"{url}#overview")
    page.reload()
    page.get_by_role("searchbox").fill("VF-0283")
    assert page.get_by_text("No open invoice", exact=True).is_visible()
    page.get_by_role("searchbox").fill("not-a-student")
    assert page.get_by_text("No students found", exact=False).is_visible()
    page.get_by_label("Term", exact=True).select_option("First term")
    assert page.get_by_text("₦7,100,000", exact=True).is_visible()

    page.goto(f"{url}#invoices")
    page.get_by_label("Status", exact=True).select_option("Paid")
    assert page.get_by_role("link", name="Zara Okafor").is_visible()
    assert page.get_by_role("link", name="Chidinma Adeleke").count() == 0
    page.get_by_role("link", name="Zara Okafor").click()
    expect(page.get_by_role("heading", name="INV-2026-0144")).to_be_visible()
    page.go_back()
    expect(page.get_by_role("heading", name="Invoices", exact=True)).to_be_visible()

    page.get_by_role("button", name="Next invoices page").click()
    expect(page.get_by_text("4–4 of 4")).to_be_visible()
    page.goto(f"{url}#debtors")
    page.get_by_label("Scope", exact=True).select_option("term")
    assert page.get_by_text("Tobi Adeyemi").count() == 0
    page.get_by_label("Scope", exact=True).select_option("all")
    prepare = page.get_by_role("button", name="Prepare reminders")
    assert prepare.is_disabled()
    page.get_by_role("checkbox", name="Select Chidinma Adeleke").check()
    assert page.get_by_text("1 selected").is_visible()
    prepare.click()
    assert page.get_by_role("dialog", name="Prepare reminders").is_visible()
    page.keyboard.press("Escape")
    assert not page.get_by_role("dialog").is_visible()

    page.goto(f"{url}#verification")
    page.get_by_role("link", name="INV-2026-0142").click()
    expect(page.get_by_role("heading", name="INV-2026-0142")).to_be_visible()
    page.get_by_role("link", name="₦50,000 awaiting verification", exact=False).click()
    approve = page.get_by_role("button", name="Approve payment")
    page.get_by_label("Confirmed amount (₦)").fill("50000")
    page.get_by_label("Bank credit date and time").fill("2026-02-18T10:14")
    approve.click()
    assert not page.get_by_role("dialog").is_visible()
    page.get_by_role("checkbox", name="I independently verified", exact=False).check()
    approve.click()
    assert page.get_by_role("dialog", name="Approval review").is_visible()
    page.keyboard.press("Escape")
    assert page.get_by_text("3 awaiting verification").is_visible()

    page.set_viewport_size({"width": 320, "height": 800})
    page.goto(f"{url}#verification")
    assert not page.locator("#claim-review").is_visible()
    page.get_by_role("link", name="Kemi Bello", exact=False).click()
    expect(page.locator("#claim-review")).to_be_focused()
    assert not page.locator("#claim-queue").is_visible()
    page.get_by_role("link", name="Transfer queue").click()
    page.get_by_label("Transfer status").select_option("Approved")
    page.get_by_role("link", name="Tobi Adeyemi", exact=False).click()
    expect(page.get_by_role("button", name="Recover receipt")).to_be_visible()
    assert not page.get_by_role("button", name="Approve payment").is_visible()
    page.get_by_text("More finance", exact=True).click()
    expect(page.get_by_role("button", name="Payment settings")).to_be_visible()
    check_layout(page, 320, "expanded navigation")
    page.get_by_text("More finance", exact=True).click()
    page.goto(f"{url}#debtors")
    page.get_by_label("Scope", exact=True).select_option("term")
    check_layout(page, 320, "selected debtor scope")


def run(chromium, output):
    output.mkdir(parents=True, exist_ok=True)
    server = ThreadingHTTPServer(("127.0.0.1", 0), partial(SimpleHTTPRequestHandler, directory=str(ROOT)))
    Thread(target=server.serve_forever, daemon=True).start()
    url = f"http://127.0.0.1:{server.server_port}/index.html"
    screenshots = []
    layouts = []
    with sync_playwright() as playwright:
        browser = playwright.chromium.launch(executable_path=chromium, args=["--no-sandbox"])
        page = browser.new_page(viewport={"width": 1440, "height": 1000})
        errors = []
        page.on("pageerror", lambda error: errors.append(str(error)))
        page.set_default_timeout(5000)
        for theme in ("light", "dark"):
            for width in WIDTHS:
                for name, route in VIEWS.items():
                    page.set_viewport_size({"width": width, "height": 1000 if width > 700 else 844})
                    page.goto(f"{url}#{route}", wait_until="load")
                    page.locator("h1").wait_for()
                    page.evaluate("(theme) => document.documentElement.dataset.theme = theme", theme)
                    check_layout(page, width, name)
                    layouts.append({"view": name, "width": width, "theme": theme})
                    if (theme == "light" and width in (390, 1440)) or (theme == "dark" and width == 1440):
                        path = output / f"{name}-{width}-{theme}.webp"
                        # Chromium screenshots always use PNG for this path, so encode
                        # the browser capture as WebP using Pillow.
                        from io import BytesIO
                        from PIL import Image

                        image = Image.open(BytesIO(page.screenshot(full_page=True)))
                        image.save(path, quality=87)
                        screenshots.append(path.name)
        for width in (390, 1440):
            page.set_viewport_size({"width": width, "height": 900})
            for name, route, open_state in (
                ("expanded-navigation", "overview", lambda: page.get_by_text("More finance", exact=True).click()),
                ("debtor-scope", "debtors", lambda: page.get_by_label("Scope", exact=True).select_option("term")),
                ("generate-dialog", "invoices", lambda: page.get_by_role("button", name="Generate invoices").click()),
                ("reject-dialog", "verification/VF-T0142", lambda: page.get_by_role("button", name="Reject submission").click()),
                ("transfer-queue", "verification", lambda: None),
            ):
                page.goto(f"{url}#{route}")
                page.reload()
                open_state()
                check_layout(page, width, name)
                path = output / f"{name}-{width}-light.webp"
                Image.open(BytesIO(page.screenshot(full_page=True))).save(path, quality=87)
                screenshots.append(path.name)
        functional_checks(page, url)
        assert not errors, errors
        browser.close()
    server.shutdown()
    server.server_close()
    print(json.dumps({"layout_checks": len(layouts), "screenshots": screenshots, "workflow_checks": "PASS", "page_errors": []}, indent=2))


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--chromium", default="/usr/bin/chromium")
    parser.add_argument("--output", type=Path, default=ROOT.parent / "screenshots")
    args = parser.parse_args()
    run(args.chromium, args.output)
