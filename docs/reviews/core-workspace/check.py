"""Measure the core staff workspaces in local Chromium with fictional records."""
import argparse
import importlib.util
import json
from pathlib import Path
from urllib.parse import parse_qs, urlparse

from playwright.sync_api import expect, sync_playwright

source = Path(__file__).resolve().parents[1] / "finance-2.0/integrated/check.py"
spec = importlib.util.spec_from_file_location("school_fixture", source)
school = importlib.util.module_from_spec(spec)
spec.loader.exec_module(school)
BASE = "http://127.0.0.1:53002"
WIDTHS = (320, 360, 375, 390, 412, 430, 768, 1024, 1280, 1440)
LEVEL = {"id": school.YEAR, "name": "Junior Secondary 2", "code": "JSS2",
         "stage": "JSS", "orderIndex": 7, "isActive": True}
ARM = {"id": school.TERM, "classLevelId": school.YEAR, "name": "JSS 2 Emerald",
       "code": "JSS2-EM", "isActive": True, "capacity": 30, "classTeacherId": None}
APPLICANT = {"id": school.OPEN, "childName": "Fictional Applicant", "gender": "FEMALE",
             "classLevel": "Junior Secondary 2", "guardianName": "Fictional Guardian",
             "guardianPhone": "00000000000", "reference": "AP-0001", "documents": 0,
             "dateOfBirth": "2014-07-20", "submittedAt": school.STAMP}
STUDENT = {"id": school.STUDENT, "firstName": "Fictional", "lastName": "Student",
           "schoolId": school.YEAR, "status": "ACTIVE", "admissionNumber": "QA-002",
           "dateOfBirth": "2014-07-20", "gender": "FEMALE"}
ROUTES = (
    ("admissions", "admissions", "Admissions", "Fictional Applicant"),
    ("students", "students", "Students", "QA-002"),
    ("enrollments", "enrollments", "Class placement", "JSS 2 Emerald"),
    ("class-levels", "settings/academic/class-levels", "Class levels", "Which classes does your school run?"),
    ("class-arms", "settings/academic/class-arms", "Class arms", "JSS 2 Emerald"),
    ("attendance", "teacher/attendance", "Attendance", "Fictional Student"),
    ("classes", "teacher/classes", "My classes", "JSS 2 Emerald"),
)

def mock(route, actor, state):
    assert route.request.method in ("GET", "OPTIONS"), route.request.method
    url = urlparse(route.request.url)
    path = url.path.split("/api/v1", 1)[-1]
    if path == "/auth/me":
        permissions = ["*"] if actor == "owner" else ["attendance.mark", "attendance.read"]
        return route.fulfill(json={
            "school": {"id": school.YEAR, "name": "Fictional School", "status": "ACTIVE", "onboardingStep": 5},
            "permissions": permissions,
            "user": {"id": school.STUDENT, "firstName": "Fictional", "lastName": actor.title(),
                     "email": f"{actor}@example.test", "tourCompletedAt": school.STAMP},
            "roles": [{"key": actor, "name": actor.title(), "permissions": permissions}],
        })
    if path == "/class-levels":
        return route.fulfill(json=[LEVEL])
    if path == "/class-arms":
        return route.fulfill(json=[ARM])
    if path == "/users":
        return route.fulfill(json=[])
    if path == "/admissions/applications":
        return route.fulfill(json={"items": [APPLICANT], "counts": {
            "SUBMITTED": 1, "UNDER_REVIEW": 0, "OFFERED": 0, "OFFER_ACCEPTED": 0,
            "ADMITTED": 0, "REJECTED": 0, "WITHDRAWN": 0,
        }})
    if path == "/students":
        return route.fulfill(json={"data": [STUDENT], "meta": {"cursor": None}})
    if path == "/enrollments":
        return route.fulfill(json={"data": [{
            "id": school.PAID, "studentId": school.STUDENT, "classArmId": school.TERM,
            "academicYearId": school.YEAR, "termId": school.TERM, "status": "ENROLLED",
        }], "meta": {"cursor": None}})
    if path == "/teacher-scope/me":
        if state == "error":
            return route.fulfill(status=503, json={"error": {"code": "FIXTURE_UNAVAILABLE", "message": "Fictional class list unavailable"}})
        return route.fulfill(json={
            "classArms": [] if state == "empty" else [ARM], "formTeacherArmIds": [school.TERM],
            "subjectsByArm": {school.TERM: [{"id": school.YEAR, "name": "Mathematics"}]},
            "currentTerm": {"id": school.TERM, "name": "First term"},
        })
    if path == "/attendance/register":
        return route.fulfill(json={"date": parse_qs(url.query)["date"][0], "classArmId": school.TERM,
                                   "termId": school.TERM, "records": [{
            "studentId": school.STUDENT, "fullName": "Fictional Student",
            "admissionNumber": "QA-002", "status": None, "note": None,
        }]})
    return school.mock(route, ["*"])

def run(output, before):
    output.mkdir(parents=True, exist_ok=True)
    results = []
    with sync_playwright() as playwright:
        browser = playwright.chromium.launch(executable_path="/usr/bin/chromium", args=["--no-sandbox"])
        for theme in ("light", "dark"):
            context = browser.new_context(color_scheme=theme, viewport={"width": 390, "height": 900})
            context.add_init_script(f"localStorage.setItem('theme', '{theme}')")
            context.add_cookies([dict(name="sk_session", value="fictional-only", url=BASE)])
            context.route("**/api/auth/session", lambda route: route.fulfill(json={"authenticated": True}))
            actor, state = "owner", "ready"
            context.route("**/api/v1/**", lambda route: mock(route, actor, state))
            page = context.new_page()
            page.set_default_navigation_timeout(120_000)
            for label, route, title, loaded in ROUTES:
                actor = "teacher" if route.startswith("teacher/") else "owner"
                page.goto(f"{BASE}/staff/{route}", wait_until="domcontentloaded")
                expect(page.get_by_role("heading", name=title, exact=True)).to_be_visible(timeout=60_000)
                expect(page.get_by_text(loaded, exact=True).first).to_be_visible(timeout=30_000)
                for width in ((390, 1440) if before else WIDTHS):
                    page.set_viewport_size({"width": width, "height": 900})
                    page.evaluate("new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))")
                    client, scroll = page.evaluate("() => [document.documentElement.clientWidth, document.documentElement.scrollWidth]")
                    results.append(dict(route=label, theme=theme, width=width, client=client, scroll=scroll))
                    if width in (390, 1440):
                        page.screenshot(path=output / f"{label}-{theme}-{width}.png")
                print(f"{theme}: {label} measured", flush=True)
                if not before and label == "attendance":
                    page.set_viewport_size({"width": 320, "height": 640})
                    page.get_by_role("button", name="Fictional Student Present").click()
                    expect(page.get_by_text("1 unsaved attendance change.", exact=False)).to_be_visible()
                    page.once("dialog", lambda dialog: dialog.accept())
            if not before:
                state = "empty"
                page.reload()
                expect(page.get_by_text("No classes yet.", exact=True)).to_be_visible()
                state = "error"
                page.reload()
                expect(page.get_by_text("Fictional class list unavailable", exact=True)).to_be_visible()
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
    parser.add_argument("--before", action="store_true")
    args = parser.parse_args()
    run(args.output, args.before)
