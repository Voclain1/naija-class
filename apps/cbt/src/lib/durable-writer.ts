import { sameAttempt, type AttemptWrite } from "./store";
import type { LocalAttempt } from "./attempt";

// What the exam screen may CLAIM about an attempt (docs/modules/cbt.md D6). The screen follows the student's taps at once, but
// "saved" and "answered" may only describe a copy the store has COMMITTED. This keeps that one rule in one tested place:
//
//   * writes reach the store one at a time, in the order they were made, so an older copy can never land after a newer one;
//   * `saved` only ever moves forward, and only on a committed write;
//   * a failed write never advances `saved`. Every copy holds the whole attempt, so a LATER committed write supersedes the
//     failure; until one does, `failed` stays true and `retry()` writes the newest copy again;
//   * `flush()` settles when every write made so far has settled, and says what is really on disk.

export interface WriterState {
  /** The newest copy the store confirmed (null until one was). */
  saved: LocalAttempt | null;
  /** The newest copy asked for, committed or not. */
  latest: LocalAttempt | null;
  /** Writes asked for and not yet settled. */
  pending: number;
  /** True while the newest failed write has not been superseded by a committed one. */
  failed: boolean;
  failure: SaveFailure | null;
}

export type SaveFailure = "storage" | "conflict";

export interface DurableWriter {
  write(attempt: LocalAttempt): void;
  flush(): Promise<WriterState>;
  retry(): Promise<WriterState>;
  state(): WriterState;
}

export function createDurableWriter(save: (attempt: LocalAttempt, expected: LocalAttempt | null, conflictId: string, archiveOnly: boolean) => Promise<AttemptWrite | void>, onChange: (s: WriterState) => void = () => {}, initial: LocalAttempt | null = null): DurableWriter {
  const conflictId = crypto.randomUUID();
  let conflictDetected = false;
  let ticket = 0;
  let savedTicket = 0;
  let failedTicket = 0;
  let failure: SaveFailure | null = null;
  let saved: LocalAttempt | null = initial;
  let latest: LocalAttempt | null = null;
  let pending = 0;
  let chain: Promise<void> = Promise.resolve();

  const state = (): WriterState => ({ saved, latest, pending, failed: failedTicket > savedTicket, failure: failedTicket > savedTicket ? failure : null });

  function write(attempt: LocalAttempt): void {
    const mine = ++ticket;
    latest = attempt;
    pending += 1;
    onChange(state());
    chain = chain.then(async () => {
      try {
        const outcome = await save(attempt, saved, conflictId, conflictDetected);
        if (outcome && outcome !== "committed") {
          conflictDetected = true;
          failure = "conflict";
          failedTicket = mine;
          return;
        }
        if (mine > savedTicket) {
          savedTicket = mine;
          saved = attempt;
        }
      } catch {
        failure = "storage";
        failedTicket = Math.max(failedTicket, mine);
      } finally {
        pending -= 1;
        onChange(state());
      }
    });
  }

  async function flush(): Promise<WriterState> {
    await chain;
    return state();
  }

  async function retry(): Promise<WriterState> {
    if (latest && state().failure === "storage") write(latest);
    return flush();
  }

  return { write, flush, retry, state };
}

/** True only when the store holds this very attempt (or a later one) — the only thing "your answers are saved" may rest on. */
export function isCommitted(s: WriterState, attempt: LocalAttempt): boolean {
  return s.saved !== null && sameAttempt(s.saved, attempt);
}
