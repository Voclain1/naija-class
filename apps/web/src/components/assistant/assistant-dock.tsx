"use client";

import { AssistantInsightCard } from "./assistant-insight-card";
import { assistantVoiceApi } from "@/lib/assistant/voice-api";
import { AssistantVoiceControls } from "@/components/assistant/assistant-voice-controls";

import { ArrowUp, BookOpen, Eraser, Loader2, Minus, Sparkles } from "lucide-react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { useCallback, useEffect, useId, useRef, useState, type KeyboardEvent } from "react";
import {
  ASSISTANT_MAX_REQUEST_CHARS,
  ASSISTANT_WORKFLOWS,
  ASSISTANT_WORKFLOW_LABELS,
  type AssistantCapabilitiesDto,
  type AssistantWorkflow,
} from "@school-kit/types";

import { Button } from "@/components/ui/button";
import { assistantApi } from "@/lib/assistant/api";
import { looksPasted, type AssistantMessage } from "@/lib/assistant/store";
import { stripBasePath } from "@/lib/base-path";
import { cn } from "@/lib/utils";

import { useAssistant } from "./assistant-provider";
import { StudentMatchesCard, StudentRecordCard, StudentSearchCard } from "./cards/student-cards";
import { TaskCard } from "./cards/task-card";

// The SchoolKit Assistant: one launcher and one panel in the staff shell
// (docs/modules/assistant-workspace.md). Mounted by the (admin) and (teacher)
// layouts; the conversation itself lives in AssistantProvider, above them.
//
// The panel never reads the page under it: no form values, messages, URLs or
// student details are taken from the screen. The only page signal it uses is
// the pathname’s first segment, to order the suggested tasks.

export function AssistantDock() {
  const { state, caps, store } = useAssistant();
  const launcherRef = useRef<HTMLButtonElement>(null);
  const open = state.open && !!caps?.enabled;

  const setOpen = useCallback((next: boolean) => {
    store.setOpen(next);
    if (!next) requestAnimationFrame(() => launcherRef.current?.focus());
  }, [store]);

  // Alt+Shift+A opens or minimises it from anywhere in the staff app.
  useEffect(() => {
    if (!caps?.enabled) return;
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.altKey && e.shiftKey && (e.key === "A" || e.key === "a")) { e.preventDefault(); setOpen(!store.snapshot().open); }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [caps?.enabled, setOpen, store]);

  if (!caps?.enabled) return null;
  return (
    <>
      {!open && (
        <button
          ref={launcherRef}
          type="button"
          onClick={() => setOpen(true)}
          aria-haspopup="dialog"
          aria-label="Open SchoolKit Assistant"
          aria-keyshortcuts="Alt+Shift+A"
          className="fixed bottom-[calc(1rem+env(safe-area-inset-bottom))] right-4 z-40 inline-flex h-12 items-center gap-2 rounded-full bg-primary px-4 text-sm font-semibold text-primary-foreground shadow-lg ring-1 ring-black/5 transition hover:brightness-110 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 motion-reduce:transition-none print:hidden sm:right-6"
        >
          <Sparkles className="h-5 w-5" aria-hidden />
          <span className="hidden sm:inline">SchoolKit Assistant</span>
          {store.hasOpenOperation() && <span className="h-2 w-2 rounded-full bg-secondary" aria-label="A task is waiting for you" />}
        </button>
      )}
      {open && <Panel caps={caps} onMinimise={() => setOpen(false)} />}
    </>
  );
}

function Panel({ caps, onMinimise }: { caps: AssistantCapabilitiesDto; onMinimise: () => void }) {
  const { state, store } = useAssistant();
  const titleId = useId();
  const composerRef = useRef<HTMLTextAreaElement>(null);
  const [seedDraft, setSeedDraft] = useState("");
  const logRef = useRef<HTMLDivElement>(null);
  const [confirmClear, setConfirmClear] = useState(false);
  const [showShortcuts, setShowShortcuts] = useState(false);

  useEffect(() => { composerRef.current?.focus(); }, []);
  // Keep the newest message in view without stealing focus.
  useEffect(() => {
    const el = logRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [state.messages.length]);

  function onKeyDown(e: KeyboardEvent<HTMLDivElement>) {
    if (e.key === "Escape" && !e.defaultPrevented) { e.stopPropagation(); onMinimise(); }
  }

  const live = Object.values(state.tasks).some((t) => t.status === "confirming" || t.status === "uncertain");

  return (
    <div
      role="dialog"
      aria-modal="false"
      aria-labelledby={titleId}
      onKeyDown={onKeyDown}
      data-sentry-mask
      className="ph-no-capture fixed inset-0 z-50 flex h-[100dvh] flex-col bg-card text-card-foreground shadow-2xl motion-safe:animate-in motion-safe:slide-in-from-right-8 print:hidden sm:inset-y-0 sm:left-auto sm:right-0 sm:w-[min(34rem,100vw)] sm:border-l sm:border-border"
    >
      <header className="flex items-start gap-3 border-b border-border px-4 pb-3 pt-[calc(0.75rem+env(safe-area-inset-top))] sm:px-5">
        <span className="mt-0.5 flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-primary/10 text-primary" aria-hidden>
          <Sparkles className="h-5 w-5" />
        </span>
        <div className="min-w-0 flex-1">
          <h2 id={titleId} className="text-base font-semibold leading-tight">SchoolKit Assistant</h2>
          <p className="text-xs text-muted-foreground">Ask questions, find information and prepare school tasks.</p>
        </div>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="h-9 px-2"
          onClick={() => (live ? setConfirmClear(true) : store.clear("user"))}
          disabled={state.messages.length === 0}
          aria-label="Clear conversation"
          title="Clear conversation"
        >
          <Eraser className="h-4 w-4" aria-hidden />
        </Button>
        <Button type="button" variant="ghost" size="sm" className="h-9 px-2" onClick={onMinimise} aria-label="Minimise assistant" title="Minimise (Esc)">
          <Minus className="h-4 w-4" aria-hidden />
        </Button>
      </header>

      {confirmClear && (
        <div role="alertdialog" aria-label="Clear conversation" className="mx-4 mt-3 rounded-lg bg-secondary/20 p-3 text-sm sm:mx-5">
          <p>A task’s outcome is still being checked. Clearing keeps a link to check it, but removes everything you typed. Clearing does not cancel anything on the server.</p>
          <div className="mt-2 flex gap-2">
            <Button size="sm" onClick={() => { store.clear("user"); setConfirmClear(false); }}>Clear anyway</Button>
            <Button size="sm" variant="outline" onClick={() => setConfirmClear(false)}>Keep it</Button>
          </div>
        </div>
      )}

      <div ref={logRef} className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-4 py-4 sm:px-5" role="log" aria-live="polite" aria-relevant="additions" aria-label="Conversation">
        {state.notice && (
          <p className="mb-3 rounded-lg bg-muted px-3 py-2 text-xs text-muted-foreground" role="status">
            {state.notice}{" "}
            <button type="button" className="underline" onClick={() => store.dismissNotice()}>Dismiss</button>
          </p>
        )}
        {state.messages.length === 0 ? <Welcome caps={caps} /> : (
          <ol className="space-y-4">
            {state.messages.map((m) => <Message key={m.id} message={m} caps={caps} />)}
          </ol>
        )}
      </div>

      <Suggestions caps={caps} expanded={showShortcuts} onToggle={() => setShowShortcuts((value) => !value)} />
      <AssistantVoiceControls onDropToText={(draft) => { setSeedDraft(draft); composerRef.current?.focus(); }} onTranscript={async (text, sessionId, signal) => {
        if (!caps.modelRouting.available) return null;
        let spoken: { turnId: string; token: string; text: string } | null = null;
        await store.sendModel(text, caps, {
          turn: async (input) => {
            const result = await assistantVoiceApi.turn(sessionId, {
              turnId: crypto.randomUUID(), inputMode: "voice", turn: input,
            }, signal);
            if (!result.interrupted && result.speech) {
              spoken = { turnId: result.turnId, token: result.speech.token, text: result.speech.text };
            }
            return result.turn;
          },
        }, undefined, signal);
        return spoken;
      }} />
      <Composer caps={caps} inputRef={composerRef} seedDraft={seedDraft} onSeedConsumed={() => setSeedDraft("")} />
    </div>
  );
}

function Welcome({ caps }: { caps: AssistantCapabilitiesDto }) {
  const { store } = useAssistant();
  const any = ASSISTANT_WORKFLOWS.some((w) => caps.workflows[w].available);
  return (
    <div className="space-y-4 py-3 text-sm sm:py-6">
      <p className="text-xl font-semibold tracking-tight">Hello! How can I help you today?</p>
      <p className="text-muted-foreground">
        {any
          ? "Ask about your school, look up a student, or describe a task. I’ll help you work through it, and you’ll review any changes before they happen."
          : "I can help you find answers in the SchoolKit guide. School administration actions aren’t available for this account."}
      </p>
      {caps.modelRouting.available && <div className="flex flex-wrap gap-2" aria-label="Suggested questions">
        {["How are fees going?", "What needs attention in attendance?", "Which online exams are open?"].map((prompt) => (
          <Button key={prompt} type="button" variant="outline" size="sm" className="h-auto min-h-9 whitespace-normal py-1 text-left"
            onClick={() => void store.sendModel(prompt, caps, assistantApi)}>{prompt}</Button>
        ))}
      </div>}
      {caps.modelRouting.available ? (
        <p className="rounded-lg bg-muted px-3 py-2 text-xs text-muted-foreground">
          What you type here is sent to SchoolKit’s AI model (provided by Anthropic) to work out the task. Don’t type names, phone numbers,
          dates of birth, passwords, PINs or bank details: put personal details in the task forms, which the AI never sees. Nothing changes until
          you approve it on a card.
        </p>
      ) : (
        <p className="rounded-lg bg-muted px-3 py-2 text-xs text-muted-foreground">
          Your requests are understood on this device and aren’t sent to an AI model. Don’t type passwords, PINs or bank details.
        </p>
      )}
    </div>
  );
}

function Message({ message: m, caps }: { message: AssistantMessage; caps: AssistantCapabilitiesDto }) {
  const { store } = useAssistant();
  if (m.role === "user") {
    return (
      <li className="flex justify-end">
        <p className="max-w-[85%] whitespace-pre-wrap break-words rounded-2xl rounded-br-md bg-primary px-3.5 py-2 text-sm text-primary-foreground">
          <span className="sr-only">You: </span>{m.text}
        </p>
      </li>
    );
  }
  const bubble = "max-w-full break-words rounded-2xl rounded-bl-md bg-muted px-3.5 py-2 text-sm";
  switch (m.kind) {
    case "text":
      return (
        <li>
          <p className={bubble}>
            <span className="sr-only">Assistant{m.model ? " (AI)" : ""}: </span>
            {m.model && <span aria-hidden className="mr-1.5 rounded bg-background px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-muted-foreground">AI</span>}
            {m.text}
          </p>
        </li>
      );
    case "insight":
      return <li><AssistantInsightCard kind={m.insight} termId={m.termId} /></li>;
    case "pending":
      return (
        <li>
          <p className={cn(bubble, "inline-flex items-center gap-2 text-muted-foreground")} role="status">
            <Loader2 className="h-4 w-4 motion-safe:animate-spin" aria-hidden />
            {m.text}
          </p>
        </li>
      );
    case "refusal":
      return (
        <li className="space-y-2">
          <p className={bubble}><span className="sr-only">Assistant: </span>{m.text}</p>
          {m.next && m.next !== "help" && caps.workflows[m.next].available && (
            <Button size="sm" variant="outline" onClick={() => store.start(m.next as AssistantWorkflow, caps)}>{ASSISTANT_WORKFLOW_LABELS[m.next]}</Button>
          )}
          {m.next === "help" && <Link href="/help/guide" className="inline-flex items-center gap-1 text-sm font-medium text-primary underline-offset-4 hover:underline"><BookOpen className="h-4 w-4" aria-hidden />Open the Getting started guide</Link>}
        </li>
      );
    case "clarify":
      return (
        <li className="space-y-2">
          <p className={bubble}><span className="sr-only">Assistant: </span>{m.text}</p>
          <div className="flex flex-wrap gap-2">
            {m.options.map((w) => (
              <Button key={w} size="sm" variant="outline" disabled={!caps.workflows[w].available} onClick={() => store.start(w, caps)}>{ASSISTANT_WORKFLOW_LABELS[w]}</Button>
            ))}
          </div>
        </li>
      );
    case "help":
      return <li><HelpAnswer id={m.id} query={m.query} hits={m.hits} /></li>;
    case "students":
      return <li><StudentMatchesCard asked={m.asked} status={m.status} studentIds={m.studentIds} /></li>;
    case "student-record":
      return <li><StudentRecordCard studentId={m.studentId} section={m.section} /></li>;
    case "lookup":
      return <li><StudentSearchCard query={m.query} classHints={m.classHints} /></li>;
    case "task":
      return (
        <li className="space-y-2">
          <p className={bubble}><span className="sr-only">Assistant: </span>{m.text}</p>
          <TaskCard taskId={m.taskId} caps={caps} />
        </li>
      );
  }
}

function HelpAnswer({ id, query, hits }: { id: string; query: string; hits: { anchor: string; title: string; path: string; excerpt: string }[] | null }) {
  const { store } = useAssistant();
  const [error, setError] = useState(false);
  useEffect(() => {
    if (hits) return;
    let live = true;
    assistantApi.help(query).then((r) => { if (live) store.setHelpHits(id, r.hits); }).catch(() => { if (live) setError(true); });
    return () => { live = false; };
  }, [hits, id, query, store]);
  if (error) return <p className="rounded-2xl bg-muted px-3.5 py-2 text-sm">I couldn’t search the guide just now. <Link className="underline" href="/help/guide">Open the guide</Link>.</p>;
  if (!hits) return <p className="rounded-2xl bg-muted px-3.5 py-2 text-sm" role="status">Searching the guide…</p>;
  if (hits.length === 0) return <p className="rounded-2xl bg-muted px-3.5 py-2 text-sm">The guide doesn’t seem to cover that. <Link className="underline" href="/help/guide">Browse the guide</Link>.</p>;
  return (
    <div className="space-y-2">
      <p className="rounded-2xl rounded-bl-md bg-muted px-3.5 py-2 text-sm"><span className="sr-only">Assistant: </span>From the Getting started guide:</p>
      {hits.map((h) => (
        <article key={h.anchor} className="rounded-xl border border-border bg-background p-3 text-sm">
          <h3 className="font-medium">{h.title}</h3>
          <p className="mt-0.5 text-xs text-muted-foreground">{h.path}</p>
          <p className="mt-2 line-clamp-5 whitespace-pre-line text-muted-foreground">{h.excerpt}</p>
          <Link className="mt-2 inline-block text-sm font-medium text-primary underline-offset-4 hover:underline" href={`/help/guide#${h.anchor}`}>Read the full section</Link>
        </article>
      ))}
    </div>
  );
}

/** Task suggestions ordered by the page’s area only (never its contents). */
function Suggestions({ caps, expanded, onToggle }: { caps: AssistantCapabilitiesDto; expanded: boolean; onToggle: () => void }) {
  const { store } = useAssistant();
  const area = stripBasePath(usePathname() ?? "/").split("/")[1] ?? "";
  const order: AssistantWorkflow[] =
    area === "finance" ? ["invoices", "reminders", "intake", "corrections"] : area === "students" ? ["intake", "corrections", "invoices", "reminders"] : [...ASSISTANT_WORKFLOWS];
  const shown = order.filter((w) => caps.workflows[w].available);
  if (shown.length === 0) return null;
  return (
    <nav aria-label="Suggested tasks" className="border-t border-border px-4 pt-2 sm:px-5">
      <button type="button" onClick={onToggle} aria-expanded={expanded} className="mb-1 text-xs font-medium text-muted-foreground underline-offset-4 hover:text-foreground hover:underline">{expanded ? "Hide task shortcuts" : "Show task shortcuts"}</button>
      {expanded && <ul className="flex flex-wrap gap-2 pb-1">
        {shown.map((w) => (
          <li key={w} className="shrink-0">
            <button type="button" onClick={() => store.start(w, caps)} className="rounded-full bg-accent px-3 py-1.5 text-xs font-medium text-accent-foreground transition hover:bg-primary/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none">
              {ASSISTANT_WORKFLOW_LABELS[w]}
            </button>
          </li>
        ))}
      </ul>}
    </nav>
  );
}

function Composer({ caps, inputRef, seedDraft, onSeedConsumed }: { caps: AssistantCapabilitiesDto; inputRef: React.RefObject<HTMLTextAreaElement | null>; seedDraft?: string; onSeedConsumed?: () => void }) {
  const { store, state } = useAssistant();
  // The draft lives in this component’s memory only (never storage).
  const [text, setText] = useState("");
  useEffect(() => {
    if (seedDraft) { setText((current) => current || seedDraft); onSeedConsumed?.(); }
  }, [seedDraft, onSeedConsumed]);
  const [tooLong, setTooLong] = useState(false);
  const id = useId();
  const thinking = state.messages.some((m) => m.role === "assistant" && m.kind === "pending");
  function submit() {
    if (!text.trim() || thinking) return;
    // A request is short; rows to paste are the one long input, and they never reach the model.
    if (text.length > ASSISTANT_MAX_REQUEST_CHARS && !looksPasted(text)) { setTooLong(true); return; }
    setTooLong(false);
    if (caps.modelRouting.available) void store.sendModel(text, caps, assistantApi);
    else store.send(text, caps);
    setText("");
  }
  return (
    <form
      className="flex items-end gap-2 px-4 pb-[calc(0.75rem+env(safe-area-inset-bottom))] pt-3 sm:px-5"
      onSubmit={(e) => { e.preventDefault(); submit(); }}
    >
      <label htmlFor={id} className="sr-only">Describe a task</label>
      <textarea
        id={id}
        ref={inputRef}
        data-ph-mask
        data-sentry-mask
        autoComplete="off"
        rows={2}
        maxLength={20_000}
        aria-describedby={tooLong ? `${id}-long` : undefined}
        value={text}
        onChange={(e) => { setText(e.target.value); store.touch(); }}
        onKeyDown={(e) => { if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); submit(); } }}
        placeholder={caps.modelRouting.available ? "Ask SchoolKit Assistant anything about your school…" : "Ask a question or describe a school task…"}
        className="max-h-40 min-h-[2.75rem] flex-1 resize-none rounded-xl border border-input bg-background px-3 py-2 text-base focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring sm:text-sm"
      />
      {tooLong && <p id={`${id}-long`} className="sr-only" role="alert">Keep requests under {ASSISTANT_MAX_REQUEST_CHARS} characters. Put student details in the task forms.</p>}
      <Button type="submit" size="sm" className={cn("h-11 w-11 rounded-full p-0")} disabled={!text.trim() || thinking} aria-label="Send request">
        <ArrowUp className="h-5 w-5" aria-hidden />
      </Button>
    </form>
  );
}
