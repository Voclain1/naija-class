import { expect, test, type BrowserContext, type Page } from "@playwright/test";

import { basePrisma, withTenant } from "@school-kit/db";

import { apiCreateEnrollment, apiCreateStudent } from "../fixtures/finance.js";
import { armId, loginAsAdmin, setupAcademicStructure, uniqueSuffix } from "../fixtures/index.js";

// Online exams — the whole examination lifecycle, in the real apps, on two
// "computers" (two browser contexts, so two IndexedDB stores), for a paper with
// two versions, three students and a theory question:
//
//   Ada   computer 1: wrong unlock code, wrong admission number, answers, the
//                     network drops, power cut (reload) while offline, carries
//                     on from what was saved, finishes by hand.
//         computer 2: sits the same exam again, answers differently.
//   Bayo  finishes with NO network, sees that it is only saved here, and the
//         answers reach the school by themselves when the network returns.
//   Chi   the invigilator adds 10 minutes; the clock runs out and the exam
//         submits itself.
//
// Then the teacher decides which of Ada's computers counts, types the theory
// marks, previews and saves to the gradebook (twice: no duplicate marks), and
// another school can reach none of it. Nothing the computers download or keep
// ever names the right answer.

const CBT_URL = "http://localhost:3003";
const DURATION = 30;

type Sheet = { accessCode: string; unlockCode: string; schoolSlug: string };

test("an examination from creation to gradebook: versions, offline, power cut, two computers, extra time, auto-submit, late sync, marks, isolation", async ({ browser }, info) => {
  test.setTimeout(600_000);
  const admin = await loginAsAdmin(browser);
  const other = await loginAsAdmin(browser); // another school, for the isolation checks
  const suffix = uniqueSuffix();
  const structure = await setupAcademicStructure(admin.api, {
    arms: [{ name: "JSS 2 Gold", code: `cbtl-gold-${suffix}` }],
    subjectName: "Basic Science",
    subjectCode: `bsl-${suffix}`,
  });
  const classArmId = armId(structure, "JSS 2 Gold");
  const pupils = [
    { first: "Ada", last: "Obi", admission: `CBTL/${suffix}/1` },
    { first: "Bayo", last: "Eze", admission: `CBTL/${suffix}/2` },
    { first: "Chi", last: "Okoro", admission: `CBTL/${suffix}/3` },
  ];
  const students: Record<string, string> = {};
  for (const p of pupils) {
    const s = await apiCreateStudent(admin.api, { admissionNumber: p.admission, firstName: p.first, lastName: p.last, dateOfBirth: "2013-05-14T00:00:00.000Z", gender: "FEMALE" });
    await apiCreateEnrollment(admin.api, { studentId: s.id, termId: structure.termId, classArmId });
    students[p.first] = s.id;
  }

  // ---- A paper with two versions: two multiple-choice questions (1 mark each) and one theory (5) ----
  const pair = { subjectId: structure.subjectId, classLevelId: structure.classLevelId };
  const approved = async (body: Record<string, unknown>) => {
    const created = await admin.api.post("questions", { data: { ...pair, ...body } });
    expect(created.ok(), await created.text()).toBe(true);
    const { id } = (await created.json()) as { id: string };
    expect((await admin.api.post(`questions/${id}/approve`)).ok()).toBe(true);
    return id;
  };
  const mcq = (text: string) =>
    approved({ topic: "Matter", type: "MULTIPLE_CHOICE", difficulty: "EASY", text, marks: 1, options: ["Solid", "Liquid", "Gas"].map((o, i) => ({ text: o, isCorrect: i === 0 })) });
  const objective = [await mcq("Ice is a…"), await mcq("Steel is a…")];
  const theory = await approved({ topic: "Matter", type: "THEORY", difficulty: "HARD", text: "Describe melting.", marks: 5, answerGuide: "Heat." });
  const components = (await (await admin.api.get("grading-scheme/components")).json()) as { id: string; label: string; weight: number }[];
  const exam = components.find((c) => /exam/i.test(c.label)) ?? components.at(-1)!;
  const title = `Basic Science lifecycle ${suffix}`;
  const paperRes = await admin.api.post("exam-papers", { data: { ...pair, termId: structure.termId, title, durationMinutes: DURATION, versionCount: 2 } });
  expect(paperRes.ok(), await paperRes.text()).toBe(true);
  const paper = (await paperRes.json()) as { id: string };
  expect(
    (await admin.api.put(`exam-papers/${paper.id}`, {
      data: { title, durationMinutes: DURATION, instructions: null, componentId: exam.id, versionCount: 2, sections: [{ title: "A", questionIds: objective }, { title: "B", questionIds: [theory] }] },
    })).ok(),
  ).toBe(true);
  expect((await admin.api.post(`exam-papers/${paper.id}/finalise`)).ok()).toBe(true);

  const now = Date.now();
  const sittingRes = await admin.api.post("cbt/sittings", {
    data: { paperId: paper.id, title, classArmIds: [classArmId], startsAt: new Date(now - 60_000).toISOString(), windowEndsAt: new Date(now + 3_600_000).toISOString(), durationMinutes: DURATION },
  });
  expect(sittingRes.ok(), await sittingRes.text()).toBe(true);
  const sitting = (await sittingRes.json()) as { id: string };
  expect((await admin.api.post(`cbt/sittings/${sitting.id}/publish`)).ok()).toBe(true);
  const sheet = (await (await admin.api.get(`cbt/sittings/${sitting.id}/invigilator-sheet`)).json()) as Sheet;

  const candidates = await withTenant(admin.schoolId, (db) => db.cbtCandidate.findMany({ where: { sittingId: sitting.id } }));
  expect(candidates).toHaveLength(3);
  // Which version a student gets is a hash of the sitting and the student (random ids here), so how the three spread
  // over the two versions is not fixed: only that the paper has two and that every candidate holds one of them.
  expect((await withTenant(admin.schoolId, (db) => db.examPaper.findUniqueOrThrow({ where: { id: paper.id } }))).versionCount).toBe(2);
  expect(candidates.every((c) => ["A", "B"].includes(c.version))).toBe(true);

  // Everything either computer ever received from the school, to be searched for the answer key at the end.
  const received: string[] = [];
  const watch = (page: Page) =>
    page.on("response", async (res) => {
      if (res.url().includes("/cbt-delivery/")) received.push(await res.text().catch(() => ""));
    });

  const newComputer = async () => {
    const context = await browser.newContext();
    const page = await context.newPage();
    watch(page);
    return { context, page };
  };
  const download = async (page: Page) => {
    await page.goto(`${CBT_URL}/${sheet.schoolSlug}`);
    await expect(page.getByRole("heading", { name: "Exams on this computer" })).toBeVisible({ timeout: 90_000 });
    await page.getByLabel("Download an exam").fill(sheet.accessCode.toLowerCase());
    await page.getByRole("button", { name: "Download" }).click();
    await expect(page.getByText(title)).toBeVisible();
  };
  const unlock = async (page: Page) => {
    await page.getByRole("button", { name: "Start this exam" }).click();
    await page.getByLabel("Invigilator: unlock code").fill(sheet.unlockCode);
    await page.getByRole("button", { name: "Unlock" }).click();
    await expect(page.getByLabel("Your admission number")).toBeVisible();
  };
  const signIn = async (page: Page, p: (typeof pupils)[number]) => {
    await page.getByLabel("Your admission number").fill(p.admission.toLowerCase());
    await page.getByRole("button", { name: "Continue" }).click();
    await expect(page.getByText(`${p.first} ${p.last[0]}.`)).toBeVisible();
  };
  const start = async (page: Page, p: (typeof pupils)[number]) => {
    await signIn(page, p);
    await page.getByRole("button", { name: "Yes, start the exam" }).click();
    await expect(page.getByRole("timer", { name: "Time left" })).toBeVisible();
  };
  const pick = (page: Page, option: "Solid" | "Liquid") => page.getByRole("radio", { name: new RegExp(option) }).check();
  const finishByHand = async (page: Page) => {
    await page.getByRole("button", { name: "Finish exam" }).click();
    await page.getByRole("button", { name: "Yes, finish" }).click();
    await expect(page.getByRole("heading", { name: "Exam finished" })).toBeVisible();
  };
  const next = (page: Page) => page.getByRole("button", { name: "Next", exact: true }).click();
  const attemptsOf = (studentName: string) =>
    withTenant(admin.schoolId, async (db) => {
      const c = await db.cbtCandidate.findFirstOrThrow({ where: { sittingId: sitting.id, studentId: students[studentName]! } });
      return db.cbtAttempt.findMany({ where: { candidateId: c.id }, orderBy: { firstReceivedAt: "asc" } });
    });

  const lab1 = await newComputer();
  const lab2 = await newComputer();
  const clockLab = await newComputer(); // Chi's computer, whose clock the test controls
  const contexts: BrowserContext[] = [lab1.context, lab2.context, clockLab.context];
  try {
    const page = lab1.page;

    // ================================================================ Ada, computer 1
    await test.step("download, a wrong unlock code and a wrong admission number are refused", async () => {
      await download(page);
      await page.getByRole("button", { name: "Start this exam" }).click();
      await page.getByLabel("Invigilator: unlock code").fill("AAAA-AAAA-AAAA");
      await page.getByRole("button", { name: "Unlock" }).click();
      await expect(page.getByText("That unlock code is not right for this exam.")).toBeVisible();
      await page.getByRole("button", { name: "Back" }).click();
      await unlock(page);
      await page.getByLabel("Your admission number").fill("NOPE/1");
      await page.getByRole("button", { name: "Continue" }).click();
      await expect(page.getByText(/not on the list for this exam/)).toBeVisible();
    });

    await test.step("answers survive the network dropping and a power cut while offline", async () => {
      await start(page, pupils[0]!);
      await pick(page, "Solid");
      await expect(page.getByRole("button", { name: "Question 1, answered" })).toBeVisible();
      const originalViewport = page.viewportSize();
      try {
        for (const width of [360, 390, 768, 1024, 1440, 1920]) {
          await page.setViewportSize({ width, height: 950 });
          const timer = page.getByRole("timer", { name: "Time left" });
          const bounds = await timer.boundingBox();
          expect(bounds).not.toBeNull();
          expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(width);
          await expect(page.getByRole("progressbar", { name: "Questions answered" })).toHaveAttribute("value", "1");
          expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width + 1);
          await page.screenshot({ path: info.outputPath(`cbt-active-exam-${width}-preview.png`) });
        }
      } finally {
        if (originalViewport) await page.setViewportSize(originalViewport);
      }

      await lab1.context.setOffline(true);
      await next(page);
      await pick(page, "Solid");
      await expect(page.getByRole("button", { name: "Question 2, answered" })).toBeVisible();

      // Power cut with no network: the app opens from this computer, not the internet, when its service worker
      // controls the page (production builds). Under `next dev` there is none, so the network returns first and the
      // rest (answers kept across the cut) is still proved; the annotation says which happened.
      const offlineCapable = await page.evaluate(() => !!navigator.serviceWorker?.controller);
      test.info().annotations.push({ type: "offline-reload", description: offlineCapable ? "reloaded with the network DOWN (service worker)" : "no service worker in this server mode; reloaded with the network back" });
      if (!offlineCapable) await lab1.context.setOffline(false);
      await page.reload();
      await expect(page.getByRole("heading", { name: "Exams on this computer" })).toBeVisible({ timeout: 60_000 });
      await unlock(page);
      await signIn(page, pupils[0]!);
      await expect(page.getByText("Welcome back. Your answers are saved.")).toBeVisible();
      await page.getByRole("button", { name: "Carry on" }).click();
      await expect(page.getByRole("button", { name: "Question 1, answered" })).toBeVisible();
      await expect(page.getByRole("button", { name: "Question 2, answered" })).toBeVisible();
      // The snapshot taken before the network dropped (the start, or question 1) may legitimately already be at the school;
      // what must NOT be there is the answer given while offline (question 2).
      if (offlineCapable) expect(Math.max(0, ...(await attemptsOf("Ada")).map((r) => r.answeredCount)), "the answer given while the network was down did not reach the school").toBeLessThan(2);
    });

    await test.step("the network returns: the answers go, and the finish is sent", async () => {
      await lab1.context.setOffline(false);
      await finishByHand(page);
      await expect(page.getByText("All answers sent to the school")).toBeVisible({ timeout: 45_000 });
      const [attempt] = await attemptsOf("Ada");
      expect(attempt).toMatchObject({ answeredCount: 2 });
      expect(attempt!.submittedAt).not.toBeNull();
    });

    // ================================================================ Bayo: finishes offline, late sync
    await test.step("finishing with no network is only 'saved here', then reaches the school by itself", async () => {
      await page.getByRole("button", { name: "Next student" }).click();
      await start(page, pupils[1]!);
      await lab1.context.setOffline(true);
      await pick(page, "Solid");
      await next(page);
      await pick(page, "Solid");
      await finishByHand(page);
      await expect(page.getByText(/saved on this computer — will send when the internet is back/)).toBeVisible({ timeout: 30_000 });
      // Only the start (sent while still online) is at the school: no answer and no finish.
      const early = await attemptsOf("Bayo");
      expect(early.every((a) => a.answeredCount === 0 && a.submittedAt === null)).toBe(true);
      await lab1.context.setOffline(false);
      await expect(page.getByText("All answers sent to the school")).toBeVisible({ timeout: 45_000 });
      const [attempt] = await attemptsOf("Bayo");
      expect(attempt).toMatchObject({ answeredCount: 2 });
      expect(attempt!.submittedAt).not.toBeNull();
    });

    // ================================================================ Ada again, on a second computer
    await test.step("the same student on another computer makes a second attempt, answered differently", async () => {
      const p2 = lab2.page;
      await download(p2);
      await unlock(p2);
      await start(p2, pupils[0]!);
      await pick(p2, "Solid");
      await next(p2);
      await pick(p2, "Liquid");
      await finishByHand(p2);
      await expect(p2.getByText("All answers sent to the school")).toBeVisible({ timeout: 45_000 });
      expect(await attemptsOf("Ada"), "one attempt per computer").toHaveLength(2);
    });

    // ================================================================ Chi: extra time, then the clock runs out
    await test.step("extra time is added by the invigilator and the exam submits itself when the clock runs out", async () => {
      const p3 = clockLab.page;
      await p3.clock.install({ time: new Date() });
      await download(p3);
      await unlock(p3);
      await start(p3, pupils[2]!);
      await pick(p3, "Solid");

      await p3.getByRole("button", { name: "Invigilator" }).click();
      await p3.getByLabel(/unlock code/i).fill(sheet.unlockCode);
      await p3.getByRole("button", { name: "Continue" }).click();
      await p3.getByRole("button", { name: "+10 min" }).click();
      await expect(p3.getByText("(already +10 min)")).toBeVisible();
      await p3.getByRole("button", { name: "Close" }).click();

      // 35 of the 40 minutes: still sitting.
      await p3.clock.fastForward("35:00");
      await expect(p3.getByRole("timer", { name: "Time left" })).toHaveText(/^0?[45]:\d\d$/);
      // The final write fails on this computer. The next student must wait
      // until the invigilator restores storage and the actual retry commits.
      await p3.evaluate(() => {
        const put = IDBObjectStore.prototype.put;
        const restore = () => { IDBObjectStore.prototype.put = put; };
        window.addEventListener("cbt-test-restore-storage", restore, { once: true });
        IDBObjectStore.prototype.put = function (...args: Parameters<typeof put>) {
          const request = put.apply(this, args);
          if (this.name === "attempts") this.transaction.abort();
          return request;
        };
      });
      await p3.clock.fastForward("06:00");
      await expect(p3.getByRole("heading", { name: "Time is up" })).toBeVisible({ timeout: 30_000 });
      await expect(p3.getByText(/could NOT be saved/)).toBeVisible();
      await expect(p3.getByRole("button", { name: "Next student" })).toBeDisabled();
      await p3.evaluate(() => window.dispatchEvent(new Event("cbt-test-restore-storage")));
      await p3.getByRole("button", { name: "Try saving again" }).click();
      await expect(p3.getByRole("button", { name: "Next student" })).toBeEnabled();
      await expect(p3.getByText("All answers sent to the school")).toBeVisible({ timeout: 45_000 });
      const [attempt] = await attemptsOf("Chi");
      expect(attempt).toMatchObject({ answeredCount: 1, extraMinutes: 10 });
      expect(attempt!.submittedAt).not.toBeNull();
    });

    // ================================================================ no answer key anywhere on the computers
    await test.step("neither the downloads, the syncs, nor what the computers keep ever name the right answer", async () => {
      expect(received.length).toBeGreaterThan(0);
      for (const body of received) {
        expect(body).not.toMatch(/isCorrect|correctOptionId|answerGuide|"correct"/i);
      }
      for (const p of [lab1.page, lab2.page]) {
        const kept = await p.evaluate(async () => {
          const dump: unknown[] = [];
          for (const info of (await indexedDB.databases?.()) ?? []) {
            if (!info.name) continue;
            const db = await new Promise<IDBDatabase>((ok, no) => {
              const r = indexedDB.open(info.name!);
              r.onsuccess = () => ok(r.result);
              r.onerror = () => no(r.error);
            });
            for (const store of Array.from(db.objectStoreNames)) {
              dump.push(await new Promise((ok) => (db.transaction(store).objectStore(store).getAll().onsuccess = (e) => ok((e.target as IDBRequest).result))));
            }
            db.close();
          }
          return JSON.stringify(dump);
        });
        expect(kept.length).toBeGreaterThan(2);
        expect(kept).not.toMatch(/isCorrect|correctOptionId|answerGuide/i);
      }
    });

    // ================================================================ the teacher
    const results = admin.page;
    await test.step("results: the teacher chooses which of Ada's computers counts and sees the flags", async () => {
      await results.goto(`/teacher/cbt/${sitting.id}`);
      await results.getByRole("link", { name: "Results" }).click();
      await expect(results.getByRole("heading", { name: "Results", level: 1 })).toBeVisible({ timeout: 60_000 });
      await expect(results.getByText("Choose which computer counts")).toBeVisible();
      await expect(results.getByText("Extra time added on this computer: 10 min")).toBeVisible();
      await expect(results.getByText("Ran over time")).toHaveCount(0);
      const originalViewport = results.viewportSize();
      try {
        for (const width of [360, 390, 768, 1024, 1440, 1920]) {
          await results.setViewportSize({ width, height: 950 });
          const theory = results.getByLabel("Theory mark for Ada Obi");
          await theory.scrollIntoViewIfNeeded();
          const box = await theory.boundingBox();
          expect(box).not.toBeNull();
          expect(box!.x).toBeGreaterThanOrEqual(0);
          expect(box!.x + box!.width).toBeLessThanOrEqual(width);
          expect(await theory.evaluate((input) => {
            const region = input.closest("table")?.parentElement?.getBoundingClientRect();
            const field = input.getBoundingClientRect();
            return !!region && field.x >= region.x && field.right <= region.right;
          })).toBe(true);
          await results.screenshot({ path: info.outputPath(`cbt-staff-results-${width}-preview.png`), fullPage: true });
        }
      } finally {
        if (originalViewport) await results.setViewportSize(originalViewport);
      }
      // Ada's second computer (1 of 2 right) is the one that counts.
      const buttons = results.getByRole("button", { name: "Use this one" });
      await expect(buttons).toHaveCount(2);
      await buttons.nth(1).click();
      await expect(results.getByText("Counts", { exact: true })).toBeVisible();
    });

    await test.step("theory marks are bounded and saved; the gradebook preview and save run twice with no duplicate marks", async () => {
      await results.getByLabel("Theory mark for Ada Obi").fill("6");
      await expect(results.getByText("Theory marks are whole numbers from 0 to 5.")).toBeVisible();
      await results.getByLabel("Theory mark for Ada Obi").fill("4");
      await results.getByLabel("Theory mark for Bayo Eze").fill("5");
      await results.getByLabel("Theory mark for Chi Okoro").fill("3");
      await results.getByRole("button", { name: "Save theory marks (3)" }).click();
      await expect(results.getByRole("cell", { name: "5", exact: true }).first()).toBeVisible();

      const expected = { Ada: 1 + 4, Bayo: 2 + 5, Chi: 1 + 3 };
      const scores = () =>
        withTenant(admin.schoolId, (db) => db.assessmentScore.findMany({ where: { componentId: exam.id, termId: structure.termId, subjectId: structure.subjectId } }));
      for (const round of [1, 2]) {
        await expect(results.getByLabel("Gradebook column")).toHaveValue(exam.id);
        await results.getByRole("button", { name: "Preview gradebook marks" }).click();
        await expect(results.getByRole("region", { name: "Gradebook preview" })).toContainText("Obi, Ada: 5/7");
        await results.getByRole("button", { name: "Save to gradebook" }).click();
        await expect(results.getByText(/Saved 3 marks? to the gradebook\./)).toBeVisible();
        const rows = await scores();
        expect(rows, `after save ${round}: one mark per student, never two`).toHaveLength(3);
        for (const [name, raw] of Object.entries(expected)) {
          expect(rows.find((r) => r.studentId === students[name])).toMatchObject({ rawScore: raw, rawOutOf: 7 });
        }
      }
    });

    await test.step("the stored attempts are exactly one per computer", async () => {
      const all = await withTenant(admin.schoolId, (db) => db.cbtAttempt.findMany({ where: { sittingId: sitting.id } }));
      expect(all).toHaveLength(4); // Ada ×2, Bayo, Chi
      expect(new Set(all.map((a) => `${a.candidateId}:${a.deviceId}`)).size).toBe(4);
      expect(all.filter((a) => a.chosen)).toHaveLength(1);
    });

    // ================================================================ another school
    await test.step("another school can read none of it, write none of it, and download nothing", async () => {
      const slug2 = (await basePrisma.school.findUniqueOrThrow({ where: { id: other.schoolId }, select: { slug: true } })).slug;
      for (const res of [
        await other.api.get(`cbt/sittings/${sitting.id}`),
        await other.api.get(`cbt/sittings/${sitting.id}/results`),
        await other.api.get(`cbt/sittings/${sitting.id}/invigilator-sheet`),
        await other.api.put(`cbt/sittings/${sitting.id}/theory-marks`, { data: { marks: [{ studentId: students.Ada, mark: 5 }] } }),
      ]) {
        expect(res.ok(), `${res.url()} must refuse another school`).toBe(false);
        expect([400, 403, 404]).toContain(res.status());
      }
      const pack = await other.api.get(`cbt-delivery/${slug2}/packs/${sheet.accessCode}`);
      expect(pack.ok(), "school 1's access code downloads nothing through school 2's address").toBe(false);
      const sync = await other.api.post(`cbt-delivery/${slug2}/sittings/${sitting.id}/answers`, { data: { deviceId: "33333333-3333-4333-8333-333333333333", attempts: [] } });
      expect(sync.ok()).toBe(false);
      const marks = await withTenant(admin.schoolId, (db) => db.cbtCandidate.findMany({ where: { sittingId: sitting.id }, select: { theoryMark: true } }));
      expect(marks.map((m) => m.theoryMark).sort()).toEqual([3, 4, 5]);
    });
  } finally {
    for (const c of contexts) await c.close();
    await admin.context.close();
    await admin.api.dispose();
    await other.context.close();
    await other.api.dispose();
  }
});
