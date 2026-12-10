# SchoolKit parallel development protocol

**Policy owner:** SchoolKit maintainer. Applies to Claude Code, Codex, other agents and human contributors. Approved direction: 2026-12-10. Effective on adoption into main; already-running sessions must be explicitly briefed now and synchronize with the adopted policy before their next merge.

**Principle:** Develop in parallel; integrate, approve and release sequentially. A clean Git merge and green individual PRs are necessary but not sufficient. All existing hard rules in [CLAUDE.md](../../CLAUDE.md), architecture, data protection, tenant isolation, financial integrity, auth, AI and release runbooks remain mandatory. This protocol adds coordination requirements; it does not weaken any gate or authorize deployment.

## 1. Before changing code (mandatory preflight)

1. Fetch current remote refs. Inspect the assigned branch, current main SHA, working tree status, open PRs, their exact heads/bases, changed paths, dependencies and recent journal/handoff entries. Do not rely solely on agent memory or stale handoffs.
2. Record the workstream, owner, goal, branch, base SHA, dependent PRs, intended paths, shared-file claims, migration plans, contract version and test environment in the workstream's issue/draft PR (or a scoped journal until a PR exists). Check for existing work before creating a branch.
3. Use a dedicated branch and separate clone or worktree per agent/workstream. Do not switch branches in another agent's directory, stash someone else's changes, share a mutable index, reset/clean another checkout or overwrite uncommitted work. Check status before every commit and review the staged diff. Branch names follow CLAUDE.md conventions.
4. Assign one accountable owner per branch. Branches start from current main unless an explicitly recorded stacked dependency is required. Never create an accidental dependency by starting from another workstream's branch. No direct commits to main, unauthorized merge, force-push or rewriting another agent's history.
5. If scope overlaps an active claim, coordinate through the maintainer/PR first. Continue non-overlapping work only. No unapproved expansion, unrelated cleanup, broad dependency upgrades or changes to test gates.

## 2. Isolation of runtime and test resources

- Each agent uses independent development/test Postgres databases and credentials, Redis instances or verified isolated namespaces, storage/buckets, ports, Compose project names, containers, volumes, generated clients/build outputs and queue/worker resources as applicable. Verify the actual resolved target before running tests, seeds or migrations; namespace isolation is insufficient if code flushes Redis or workers consume shared queues.
- Never reset, migrate, seed, truncate or stop another workstream's resources. Never use production credentials, customer data or live services for development; use fictional fixtures and sandbox/mocked providers. No real payment, SMS, email or notification side effects.
- Do not copy or commit secrets, environment files, database dumps (including dump.rdb), private keys, credentials, generated artifacts or customer data. Keep approved example configuration free of secrets.
- Isolation failures block the affected operation, not unrelated development. Report what is blocked and the safe alternative.

## 3. Ownership and coordination

Default division for a split feature: backend owner owns API services/controllers, database schema/migrations/policies, authorization, business logic, shared DTO/Zod contracts and backend tests. Frontend owner owns web/mobile presentation, client integration, responsive workflows and browser tests. Frontend can work against an agreed mock contract before backend completion; mock success is not integration evidence. Neither owner silently edits the other's area; request changes through the handoff or obtain a scoped claim approved by the maintainer.

The following are shared/high-risk surfaces and require a named writer or explicit coordinated change before editing:
- packages/db/prisma/schema.prisma, migrations, policies, seeds and DB exports;
- packages/types shared DTOs, schemas, barrel exports and compatibility contracts;
- authentication, session revocation, role/permission definitions and seeds, tenant/RLS and audit infrastructure;
- academic class/subject/teacher assignment invariants, grading, report history, timetable and CBT permissions;
- app module wiring, lockfiles, workspace config, shared UI/navigation, CI/release workflows, deployment scripts and global test fixtures;
- root agent instructions, global handoff/latest-state and deferred-work docs.

Claims may be scoped to a model, migration series, API contract or file section, but the accountable integrator must reconcile overlapping edits. A claim is a coordination record, not a Git lock. If ownership is unclear, stop editing that shared surface and escalate. Never resolve overlapping changes by accepting all ours/theirs; preserve both sets of invariants and ask the relevant owners to review. Changes to auth, finance, grading, migrations, production releases or CI require explicit maintainer review.

## 4. API contract and handoffs

Backend owner publishes a versioned contract in the scoped module doc/PR before frontend integration: routes/methods, DTOs and validation, permission matrix, state transitions, errors, idempotency/concurrency rules, compatibility and examples with fictional data. Frontend confirms the exact contract revision. Breaking changes require agreement and a new revision; avoid breaking existing deployed clients (including mobile). Do not duplicate backend authorization or business logic in frontend mocks.

At handoff, record exact head/base SHAs and PR links, files changed/claimed, migrations and order, contract revisions, dependencies, tests actually run (commands, counts, failures, skips and links), security/data risks, pending decisions, rollout and recovery constraints. Distinguish implemented, locally tested, CI-qualified, merged, deployed and production-verified. Do not claim another agent's checks as your own.

Write a unique scoped dated journal, e.g. docs/journal/YYYY-MM-DD-staff-backend.md. Update the scoped PR with current status. For parallel sessions, this is the authoritative handoff; only the designated documentation integrator updates docs/CODEX_HANDOFF.md's global Latest state and shared deferred records after reconciliation. Preserve other entries. This narrowly supersedes the single-writer global-handoff assumption in AGENTS.md, not its other requirements.

## 5. Database and migration discipline

- One coordinated schema/migration writer at a time for overlapping changes; reserve unique ordered migration names with the integrator. Inventory pending migrations from main and open dependency PRs before authoring SQL. Check ordering against actual dependencies, not wall-clock timestamps alone.
- Never edit, rename, delete or regenerate a migration already applied to shared/staging/production environments; correct it with a forward migration. Do not rewrite another agent's draft migration without coordination. Never manually manipulate the migration ledger to conceal drift.
- Prefer additive expand/contract changes and backward-compatible API/data changes. Destructive steps require explicit approval, dependency/impact analysis, verified backup and rehearsed recovery; no implicit approval in a feature PR.
- Test fresh install and upgrade from the current deployed/approved baseline with representative synthetic legacy data, using actual production PostgreSQL major version and restricted runtime role. On the integrated candidate, apply the complete ordered migration chain, inspect drift/checksums, verify RLS/permissions, record counts, constraints, historical results/financial integrity, and retry/recovery behavior. Test rollback compatibility; do not assume application rollback reverses database migrations.
- No production migration or production environment change from development sessions. Follow the approved release pipeline/runbooks.

## 6. PR and CI requirements

- One coherent scoped PR per component/workstream, draft until ready; stacked PRs must declare their dependencies and intended merge order. Use conventional commits and existing squash-merge policy. No merge solely because GitHub says mergeable.
- PR body records scope, owner, base/head, dependencies, shared files/migrations, compatibility, evidence, outstanding risks and release/rollback plan. Review diff for accidental artifacts, secrets and unrelated changes before requesting approval.
- Run focused tests while developing and the repository's applicable lint/typecheck/unit/build/API/Playwright and release qualification gates on the exact candidate. No skipped tests, reduced assertions, disabled jobs or invented results to obtain green. Document legitimate existing path-based CI skips; force full qualification for integrated release candidates.
- Current main CI only targets specific PR base branches; a stacked or integration PR may not trigger it. Inspect actual workflow triggers and runs. Use existing authorized qualification/manual mechanisms or an explicitly reviewed CI fix if needed; absence of a workflow is not a pass.
- Recheck current main, dependency heads, conflicts and test evidence before review/merge. New commits, changed dependency heads or a changed tested merge tree invalidate affected evidence. Requalify the resulting merge candidate against current main. Avoid unnecessary CI reruns; never trade away mandatory coverage to save quota.

## 7. Integration and sequential release

The maintainer designates an integration owner and merge order. A temporary integration branch is for testing selected, exact PR heads together against current main; no direct production deployment from it. Record SHAs, dependency graph and integrated tree. Do not treat this branch as permission to merge feature work, or merge the same changes twice. Prefer merging reviewed feature PRs individually in dependency order; rebase/retarget dependent PRs after squash merges and verify their diffs contain only intended remaining changes.

Before the first merge, qualify interactions among concurrently selected changes, including all current real-stack scenarios for high-risk/release changes and new scenarios for the feature. Re-run relevant/full gates as required after reconciling or merging onto updated main. Maintain a single release owner; if main automatically triggers a release, a merge is a potential production action and must be approved as such. Do not merge another release-producing PR while the previous release is running or unhealthy. Do not change release concurrency or branch protection to bypass this.

Release gates: approved scope and exact candidate; required CI and qualification evidence; migration ordering and upgrade/recovery proof; tested tenant/auth boundaries and regression flows; backup/restore and rollback compatibility per runbook; maintainer approval; post-merge CI, deployment status and smoke checks against approved safe test accounts. Check production health and confirm the release is complete before the next one. If a gate fails, stop further merges/releases, report evidence, preserve data/logs safely and follow the authorized incident/rollback procedure. No ad hoc production fixes or manual destructive changes.

## 8. Workstream coordination at adoption

Snapshot (2026-12-10; refresh before use, not a live tracker):
- Academic configuration: #597 -> #598 (stacked). Academic owner coordinates existing schema/migration series, shared grading contracts and result-history invariants.
- CBT durability: #599. Keep changes scoped to CBT; any shared auth, schema or academic change requires a claim.
- Staff management: proposed separate feat/staff-management-backend (Claude Code) and feat/staff-management-frontend (Codex), with an integration/staff-management-v2 candidate if needed. Backend may audit, draft contract and implement non-overlapping changes now; coordinate schema/assignment changes with academic owner before writing. Frontend can develop independently using the approved contract.
- Suggested merge order, subject to readiness and owner approval: #599, #597, #598, staff backend, staff frontend. A narrowly scoped urgent staff fix may be advanced only after dependency and release qualification review. No current PR is approved for merge by this document.

## 9. Enforcement and exceptions

This is a mandatory repository policy, not automatic technical enforcement. Agent startup instructions point here; the PR template requests evidence. Maintainer reviews compliance and existing GitHub required checks/release guards enforce their own rules. Any proposed ruleset, automated enforcement or workflow change is separate, reviewed work; do not imply it is installed. No exception may waive tenant, data, money, authorization or production safety. Other exceptions must be explicitly approved, scoped, documented and time-limited.
