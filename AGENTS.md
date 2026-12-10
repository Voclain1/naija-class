# AGENTS.md

This repo is normally driven with Claude Code, whose build/architecture/
convention guide lives in `CLAUDE.md` at this same root. That file is **not**
Claude-Code-specific — read it in full before making any change. Every "Hard
rule" in it (multi-tenancy, money, auth, AI, git) applies no matter which
coding agent is doing the work.

## Mandatory parallel development protocol

Before making changes, read [docs/development/parallel-development-protocol.md](docs/development/parallel-development-protocol.md) and complete its preflight. This applies to every agent and human contributor, including existing sessions before their next merge. Use isolated branches, worktrees and test resources; coordinate shared files and migrations; record dependencies, handoffs and exact test evidence; obtain explicit maintainer approval for merges and releases. The protocol supplements all existing hard rules. Its scoped handoff rule controls global documentation ownership during parallel work.

## If you are Codex (or any agent other than Claude Code) picking this up temporarily

1. Read `CLAUDE.md` first, in full. It is the canonical source of truth for
   tech stack, monorepo layout, naming conventions, and the hard rules.
2. Then read `docs/CODEX_HANDOFF.md`. It exists specifically to carry context
   that would normally live in Claude Code's private, cross-session memory
   (`~/.claude/...` on the maintainer's machine) — a store you have no access
   to. It covers environment quirks, hard-won debugging lessons, and the
   state of things as of the handoff date.
3. `docs/deferred.md` tracks known-but-not-yet-fixed issues and follow-ups —
   check it before assuming something broken or missing is news.
4. `docs/journal/` has dated session logs from past work (the latest entry
   is the newest file there; `docs/journal/2026-10-08.md` is a catch-up
   covering 2026-09-06 to 2026-10-08). Skim recent entries if
   `docs/deferred.md` and `docs/CODEX_HANDOFF.md` don't answer a question.
5. Work the same way this project already works: one module per PR,
   Conventional Commits, never commit directly to `main`, never touch
   `.env`/secrets/`dist/`/`node_modules/`/generated Prisma client, and follow
   the multi-tenancy/money/auth/AI hard rules in `CLAUDE.md` exactly — those
   exist to prevent cross-tenant data leaks and real financial bugs, not as
   style preferences.
6. Before finishing a session: add a dated entry to `docs/journal/` in the
   same style as existing entries, and record the scoped handoff in the PR. During parallel work, only the
   designated documentation integrator updates `docs/CODEX_HANDOFF.md`'s
   "Latest state" after reconciling the workstreams; do not overwrite a
   concurrent handoff.
