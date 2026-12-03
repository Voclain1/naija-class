"""Audit the running staff app against deterministic fictional API fixtures."""
import argparse
import importlib.util
import json
from pathlib import Path

from playwright.sync_api import expect, sync_playwright

SOURCE = Path(__file__).resolve().parents[1] / "finance-2.0/integrated/check.py"
spec = importlib.util.spec_from_file_location("finance_fixture", SOURCE)
fixture = importlib.util.module_from_spec(spec)
spec.loader.exec_module(fixture)
BASE = "http://127.0.0.1:3001"
WIDTHS = (320, 360, 375, 390, 412, 430, 768, 1024, 1280, 1440)

MEASURE = """elements => elements.flatMap(element => {
  const rect = element.getBoundingClientRect();
  if (!rect.width || !rect.height) return [];
  const issues = [];
  const label = element.getAttribute('aria-label') || element.textContent.trim().slice(0, 70) || element.tagName;
  if (rect.left < -1 || rect.right > document.documentElement.clientWidth + 1) {
    issues.push({ label, boundary: 'viewport', left: rect.left, right: rect.right });
  }
  if (element.clientWidth && element.scrollWidth > element.clientWidth + 1) {
    issues.push({ label, boundary: 'self', width: element.clientWidth, scroll: element.scrollWidth });
  }
  for (let parent = element.parentElement; parent; parent = parent.parentElement) {
    if (getComputedStyle(parent).display === 'contents') continue;
    const box = parent.getBoundingClientRect();
    if (rect.left < box.left - 1 || rect.right > box.right + 1) {
      issues.push({ label, boundary: parent.tagName, right: rect.right, parentRight: box.right });
      break;
    }
  }
  return issues;
})"""


def long_data(route):
    if "/finance/collection-by-level?" in route.request.url:
        return route.fulfill(json={"termId": fixture.TERM, "termName": "First term", "groups": [
            {"groupId": fixture.YEAR, "label": "Junior Secondary — " + "InternationalCurriculum" * 4,
             "billed": 998765432100, "collected": 945678912300, "percent": 95},
        ]})
    if "/finance/revenue-trajectory?" in route.request.url:
        return route.fulfill(json={"termId": fixture.TERM, "termName": "First term",
            "termStartDate": "2026-09-07", "termEndDate": "2026-12-18", "asOf": "2026-09-21",
            "totalInvoiced": 998765432100, "totalCollected": 945678912300,
            "buckets": [
                {"weekStart": "2026-09-07", "kind": "BEFORE_TERM", "label": "Before term",
                 "invoiced": 998765432100, "collected": 945678912300, "isFuture": False},
                {"weekStart": "2026-09-21", "kind": "IN_TERM", "label": "Week 2",
                 "invoiced": 998765432100, "collected": 945678912300, "isFuture": False},
                {"weekStart": "2026-09-28", "kind": "IN_TERM", "label": "Week 3",
                 "invoiced": None, "collected": None, "isFuture": True},
            ]})
    return fixture.mock(route, fixture.PERMISSIONS)


def run(output, theme, enlarged, height, baseline):
    output.mkdir(parents=True, exist_ok=True)
    evidence = []
    with sync_playwright() as playwright:
        browser = playwright.chromium.launch(executable_path="/usr/bin/chromium", args=["--no-sandbox"])
        context = browser.new_context(**playwright.devices["Pixel 7"])
        context.add_init_script(f"localStorage.setItem('theme', '{theme}')")
        context.add_cookies([dict(name="sk_session", value="fictional-only", url=BASE)])
        context.route("**/api/auth/session", lambda route: route.fulfill(json={"authenticated": True}))
        context.route("**/api/v1/**", long_data)
        page = context.new_page()
        page.goto(BASE + "/staff/finance/dashboard")
        chart = page.get_by_role("img", name="Revenue trajectory:", exact=False)
        expect(chart).to_be_visible(timeout=90000)
        expect(page.get_by_role("progressbar", name="fee collection", exact=False)).to_be_visible()
        page.evaluate("document.fonts.ready")
        if enlarged:
            page.add_style_tag(content="html { font-size: 125% }")
        for width in WIDTHS:
            page.set_viewport_size(dict(width=width, height=height))
            chart.scroll_into_view_if_needed()
            bounds = chart.bounding_box()
            page.touchscreen.tap(bounds["x"] + bounds["width"] * .48, bounds["y"] + bounds["height"] / 2)
            if baseline:
                chart.evaluate("""element => element.dispatchEvent(new MouseEvent('mousemove', {
                    bubbles: true, clientX: element.getBoundingClientRect().left + element.clientWidth * .48 }))""")
            else:
                expect(page.get_by_role("tooltip")).to_be_visible()
            card = chart.locator("../../..")
            collection = page.get_by_role("progressbar", name="fee collection", exact=False).locator("../../..")
            issues = card.locator("div, span, svg, p, h2").evaluate_all(MEASURE)
            issues += collection.locator("div, span, p, h2").evaluate_all(MEASURE)
            widths = page.evaluate("""() => ({ scroll: document.documentElement.scrollWidth,
                client: document.documentElement.clientWidth, inner: innerWidth })""")
            evidence.append(dict(width=width, theme=theme, enlarged=enlarged, height=height, document=widths, issues=issues))
            if width in (320, 390, 430, 1440):
                card.screenshot(path=output / f"trajectory-{theme}-{width}.png")
                collection.screenshot(path=output / f"classes-{theme}-{width}.png")
        browser.close()
    (output / f"boundaries-{theme}.json").write_text(json.dumps(evidence, indent=2) + "\n")
    print([(row["width"], len(row["issues"])) for row in evidence])
    return not any(row["issues"] or row["document"]["scroll"] > row["document"]["client"] + 1 for row in evidence)


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("output", type=Path)
    parser.add_argument("--theme", choices=("light", "dark"), default="light")
    parser.add_argument("--enlarged", action="store_true")
    parser.add_argument("--height", type=int, default=890)
    parser.add_argument("--baseline", action="store_true")
    args = parser.parse_args()
    raise SystemExit(0 if run(args.output, args.theme, args.enlarged, args.height, args.baseline) else 1)
