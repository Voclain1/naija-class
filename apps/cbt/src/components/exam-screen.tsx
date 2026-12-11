"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import type { CbtPackCandidate } from "@school-kit/types";

import {
  addExtraTime,
  answeredCount,
  choose,
  formatClock,
  goTo,
  noteFocusLoss,
  questionsFor,
  remainingMs,
  submit,
  type LocalAttempt,
} from "@/lib/attempt";
import { optionLetter } from "@/lib/format";
import { createDurableWriter, isCommitted, type DurableWriter, type SaveFailure } from "@/lib/durable-writer";
import { saveAttempt } from "@/lib/store";
import { describeSync, syncSitting, type SyncState } from "@/lib/sync";

import { InvigilatorCode, type OpenedPack } from "./before-exam";
import { Button } from "./ui";

// The exam itself (docs/modules/cbt.md D6, D7). Every choice is saved on this
// machine before anything else happens; answers go to the school every 30
// seconds when the internet is up. The clock is wall time from the start.
// Leaving the exam window is counted; copying and pasting are off.

const SYNC_EVERY_MS = 30_000;
const WARN_AT_MS = 5 * 60_000;

export function ExamScreen({
  opened,
  candidate,
  initial,
  onDone,
}: {
  opened: OpenedPack;
  candidate: CbtPackCandidate;
  initial: LocalAttempt;
  /** `saved` is false only when the school's computer could not store the final copy (time ran out while storage was failing). */
  onDone: (attempt: LocalAttempt, timeUp: boolean, saved: boolean, durableBase: LocalAttempt | null, failure: SaveFailure | null) => void;
}) {
  const { pack, payload, key } = opened;
  const env = pack.envelope;
  const questions = useMemo(() => questionsFor(payload, initial.version), [payload, initial.version]);
  const [attempt, setAttempt] = useState(initial);
  // What is already written to this computer's storage. The choice the student just made shows at once; "answered" only follows this.
  const [saved, setSaved] = useState(initial);
  const latest = useRef(initial);
  const [now, setNow] = useState(() => new Date());
  const [sync, setSync] = useState<SyncState | null>(null);
  const [saveError, setSaveError] = useState<SaveFailure | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [invigilator, setInvigilator] = useState<"closed" | "code" | "open">("closed");
  const finishing = useRef(false);

  // The tapped choice shows at once. "Answered" and "Saved on this computer" follow the DURABLE copy only: they are shown once
  // the store has committed the write (src/lib/durable-writer.ts: ordered writes, `saved` only moves forward, a failed write
  // never advances it). Showing them first meant a power cut or reload between the tap and the write lost an answer the
  // student had been told was kept.
  const [pending, setPending] = useState(false);
  const [finishError, setFinishError] = useState(false);
  const writer = useRef<DurableWriter | null>(null);
  writer.current ??= createDurableWriter(saveAttempt, (s) => {
    if (s.saved) setSaved(s.saved);
    setSaveError(s.failure);
    setPending(s.pending > 0);
  }, initial);
  const persist = useCallback((next: LocalAttempt) => {
    if (next === latest.current) return;
    latest.current = next;
    setAttempt(next);
    writer.current?.write(next);
  }, []);

  const runSync = useCallback(async () => setSync(await syncSitting(pack.slug, pack.sittingId, key)), [pack.slug, pack.sittingId, key]);

  const finish = useCallback(
    async (timeUp: boolean) => {
      if (finishing.current) return;
      finishing.current = true;
      setFinishError(false);
      const done = submit(latest.current, new Date());
      persist(done);
      const w = writer.current!;
      let st = await w.flush();
      if (st.failure === "storage") st = await w.retry(); // one more try before telling anyone it failed
      const committed = isCommitted(st, done);
      if (!committed && !timeUp && st.failure !== "conflict") {
        // Never say "finished, your answers are saved" over a copy this computer could not store: stay here and say so.
        finishing.current = false;
        setConfirming(false);
        setFinishError(true);
        return;
      }
      if (committed) void runSync();
      onDone(done, timeUp, committed, st.saved, st.failure);
    },
    [persist, runSync, onDone],
  );

  useEffect(() => {
    if (!saveError && !pending) return;
    const warn = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = ""; };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [saveError, pending]);

  // The clock.
  useEffect(() => {
    const timer = setInterval(() => setNow(new Date()), 1000);
    return () => clearInterval(timer);
  }, []);
  const left = remainingMs(attempt, env.durationMinutes, now);
  useEffect(() => {
    if (left === 0) void finish(true);
  }, [left, finish]);

  // Sending: now (so the school sees the start), every 30 s, and on reconnect.
  useEffect(() => {
    void runSync();
    const timer = setInterval(() => void runSync(), SYNC_EVERY_MS);
    const online = () => void runSync();
    window.addEventListener("online", online);
    return () => {
      clearInterval(timer);
      window.removeEventListener("online", online);
    };
  }, [runSync]);

  // Leaving the exam (another window, another tab, minimised) counts once
  // per leave, however many events the browser fires for it.
  useEffect(() => {
    let away = false;
    const leave = () => {
      if (away || finishing.current) return;
      away = true;
      persist(noteFocusLoss(latest.current));
    };
    const back = () => {
      away = false;
    };
    const visibility = () => (document.visibilityState === "hidden" ? leave() : back());
    window.addEventListener("blur", leave);
    window.addEventListener("focus", back);
    document.addEventListener("visibilitychange", visibility);
    return () => {
      window.removeEventListener("blur", leave);
      window.removeEventListener("focus", back);
      document.removeEventListener("visibilitychange", visibility);
    };
  }, [persist]);

  const questionHeading = useRef<HTMLHeadingElement>(null);
  function navigate(to: number) {
    persist(goTo(latest.current, to));
    requestAnimationFrame(() => questionHeading.current?.focus());
  }

  const index = Math.min(attempt.current, Math.max(0, questions.length - 1));
  const question = questions[index];
  const answered = answeredCount(saved);
  const block = (e: React.SyntheticEvent) => e.preventDefault();

  if (!question) {
    return <p className="p-6">This exam has no questions for your version. Tell the invigilator.</p>;
  }

  return (
    <div className="exam-no-select flex min-h-screen flex-col" onCopy={block} onCut={block} onPaste={block} onContextMenu={block}>
      <header className={`sticky top-0 z-10 border-b px-4 py-3 ${left <= WARN_AT_MS ? "bg-amber-100 text-amber-950" : "bg-card"}`}>
        <div className="mx-auto grid max-w-6xl grid-cols-[minmax(0,1fr)_auto] items-center gap-3">
        <div className="min-w-0">
          <p className="break-words font-semibold leading-tight">{env.title}</p>
          <p className="mt-1 break-words text-sm opacity-80">
            {candidate.displayName} · {candidate.armName}
          </p>
        </div>
        <div className="text-right">
          <span className="sr-only" aria-live="polite">{left > 0 && left <= 60_000 ? "One minute or less remaining" : left > 0 && left <= 300_000 ? "Five minutes or less remaining" : ""}</span>
          <p className="rounded-lg border bg-card px-3 py-1 text-xl font-semibold tabular-nums text-foreground sm:text-3xl" aria-label="Time left" role="timer">
            {formatClock(left)}
          </p>
          {left <= WARN_AT_MS ? <p className="text-sm font-medium text-amber-900">Less than 5 minutes left</p> : null}
        </div>
        </div>
      </header>

      <div className="mx-auto flex w-full max-w-6xl flex-1 flex-col gap-6 px-4 py-5 lg:grid lg:grid-cols-[minmax(0,1fr)_17rem] lg:items-start">
        <main className="flex min-w-0 flex-1 flex-col gap-5">
          {saveError === "conflict" ? <div role="alert" className="rounded-xl border border-destructive/40 bg-destructive/5 p-4">
            <p className="font-semibold">Another tab changed this attempt</p>
            <p className="mt-1 text-sm">Stop answering and call the invigilator. Both copies remain on this computer. The invigilator can export the competing copy from the exam list for staff review.</p>
          </div> : null}
          {index === 0 || questions[index - 1]?.sectionTitle !== question.sectionTitle ? (
            <div className="rounded-md bg-muted/40 p-3">
              <p className="font-medium">{question.sectionTitle}</p>
              {question.sectionInstructions ? <p className="whitespace-pre-wrap text-sm">{question.sectionInstructions}</p> : null}
            </div>
          ) : null}

          <a href="#question-navigator" className="self-start text-sm font-medium text-primary underline underline-offset-4 lg:hidden">Jump to question navigator</a>
          <fieldset disabled={saveError === "conflict"} className="flex min-w-0 flex-col gap-4">
            <legend className="mb-3 flex w-full items-baseline justify-between gap-3">
              <span className="text-sm text-muted-foreground">
                Question {index + 1} of {questions.length}
              </span>
              <span className="text-sm text-muted-foreground">
                {question.marks} mark{question.marks === 1 ? "" : "s"}
              </span>
            </legend>
            <h1 ref={questionHeading} tabIndex={-1} className="scroll-mt-32 whitespace-pre-wrap break-words text-xl font-medium leading-relaxed sm:text-2xl">{question.text}</h1>
            <div className="flex flex-col gap-2">
              {question.options.map((option, i) => {
                const picked = attempt.answers[question.itemId] === option.id;
                return (
                  <label
                    key={option.id}
                    className={`flex cursor-pointer items-start gap-3 rounded-md p-4 text-lg transition-colors ${picked ? "bg-primary/15 ring-2 ring-primary" : "bg-card ring-1 ring-border hover:bg-muted"}`}
                  >
                    <input
                      type="radio"
                      name={`q-${question.itemId}`}
                      className="mt-1.5 h-5 w-5 accent-[hsl(var(--primary))]"
                      checked={picked}
                      onChange={() => persist(choose(latest.current, question.itemId, option.id))}
                    />
                    <span className="font-medium">{optionLetter(i)}.</span>
                    <span className="min-w-0 whitespace-pre-wrap break-words">{option.text}</span>
                  </label>
                );
              })}
            </div>
          </fieldset>

          <div className="flex flex-wrap gap-2">
            <Button variant="outline" disabled={index === 0} onClick={() => navigate(index - 1)}>
              Previous
            </Button>
            {index < questions.length - 1 ? (
              <Button onClick={() => navigate(index + 1)}>Next</Button>
            ) : null}
            <Button variant={index === questions.length - 1 ? "primary" : "outline"} className="ml-auto" onClick={() => setConfirming(true)}>
              Finish exam
            </Button>
          </div>

          {confirming ? (
            <div className="flex flex-col gap-3 rounded-lg bg-amber-50 p-5" role="alertdialog" aria-labelledby="finish-heading">
              <p id="finish-heading" className="text-lg font-medium">
                Finish the exam?
              </p>
              <p>
                You have answered {answered} of {questions.length} questions.
                {answered < questions.length ? ` ${questions.length - answered} not answered.` : ""} Once you finish, you cannot change
                your answers.
              </p>
              <div className="flex gap-2">
                <Button onClick={() => void finish(false)}>Yes, finish</Button>
                <Button variant="outline" onClick={() => setConfirming(false)}>
                  Go back
                </Button>
              </div>
            </div>
          ) : null}
        </main>

        <aside className="flex w-full min-w-0 flex-col gap-4 rounded-xl border bg-card p-4 lg:sticky lg:top-28">
          <nav id="question-navigator" tabIndex={-1} aria-label="Questions" className="flex scroll-mt-32 flex-col gap-3">
            <h2 className="font-semibold">Questions</h2>
            <p className="text-sm text-muted-foreground">
              {answered} of {questions.length} answered
            </p>
            <progress className="h-2 w-full accent-primary" value={answered} max={questions.length} aria-label="Questions answered" />
            <div className="grid grid-cols-6 gap-1.5 lg:grid-cols-5">
              {questions.map((q, i) => {
                const done = Boolean(saved.answers[q.itemId]);
                return (
                  <button
                    key={q.itemId}
                    type="button"
                    aria-label={`Question ${i + 1}${done ? ", answered" : ""}`}
                    aria-current={i === index ? "step" : undefined}
                    onClick={() => navigate(i)}
                    className={`h-10 rounded text-sm font-medium tabular-nums focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 ${i === index ? "ring-2 ring-foreground" : ""} ${done ? "bg-primary text-primary-foreground" : "bg-muted"}`}
                  >
                    {i + 1}
                  </button>
                );
              })}
            </div>
          </nav>

          <p className="text-xs text-muted-foreground" aria-live="polite">
            {saveError ? (
              <span className="text-destructive">Your latest answer is NOT saved on this computer. Tell the invigilator.</span>
            ) : pending ? (
              <>Saving…</>
            ) : (
              <>Saved on this computer. {describeSync(sync)}</>
            )}
          </p>
          {saveError !== "conflict" && (saveError || finishError) ? (
            <div className="flex flex-col gap-2 rounded-md bg-red-50 p-3 text-sm" role="alert">
              <p className="font-medium text-red-900">
                {finishError
                  ? "The exam could not be finished because your answers could not be saved on this computer."
                  : "This computer cannot save your answers right now."}
              </p>
              <p>Do not switch it off or close this page. Tell the invigilator, then try saving again.</p>
              <Button variant="outline" className="h-9 self-start px-3 text-sm" onClick={() => void (finishError ? finish(false) : writer.current?.retry())}>
                Try saving again
              </Button>
            </div>
          ) : null}

          <div className="text-sm">
            {invigilator === "closed" ? (
              <button type="button" className="text-muted-foreground underline" onClick={() => setInvigilator("code")}>
                Invigilator
              </button>
            ) : invigilator === "code" ? (
              <div className="flex flex-col gap-2">
                <InvigilatorCode opened={opened} label="Continue" onConfirmed={() => setInvigilator("open")} />
                <button type="button" className="self-start text-muted-foreground underline" onClick={() => setInvigilator("closed")}>
                  Cancel
                </button>
              </div>
            ) : (
              <div className="flex flex-col gap-2 rounded-md bg-muted/40 p-3">
                <p>Add time for this student{attempt.extraMinutes ? ` (already +${attempt.extraMinutes} min)` : ""}:</p>
                <div className="flex gap-2">
                  {[5, 10, 15].map((m) => (
                    <Button key={m} variant="outline" className="h-9 px-3 text-sm" onClick={() => persist(addExtraTime(latest.current, m))}>
                      +{m} min
                    </Button>
                  ))}
                </div>
                <button type="button" className="self-start text-muted-foreground underline" onClick={() => setInvigilator("closed")}>
                  Close
                </button>
              </div>
            )}
          </div>
        </aside>
      </div>
    </div>
  );
}
