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
    offenders = page.locator("main :is(button, a[href], input, select)").evaluate_all(
        """elements => elements.filter(e => {
          const r = e.getBoundingClientRect();
          return r.width > 0 && (r.left < -1 || r.right > innerWidth + 1);
        }).map(e => e.textContent.trim() || e.id)"""
    )
    assert not offenders, (width, name, offenders)


def functional_checks(page, url):
    page.goto(f"{url}#overview")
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

    page.goto(f"{url}#debtors")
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
    menu = page.get_by_role("button", name="Finance menu")
    menu.click()
    assert menu.get_attribute("aria-expanded") == "true"
    page.get_by_role("navigation", name="Finance sections").get_by_role("link", name="Overview").click()
    expect(menu).to_have_attribute("aria-expanded", "false")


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
                    if (theme == "light" and width in (390, 1440)) or (theme == "dark" and width == 1440 and name == "overview"):
                        path = output / f"{name}-{width}-{theme}.webp"
                        # Chromium screenshots always use PNG for this path, so encode
                        # the browser capture as WebP using Pillow.
                        from io import BytesIO
                        from PIL import Image

                        image = Image.open(BytesIO(page.screenshot(full_page=True)))
                        image.save(path, quality=87)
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
