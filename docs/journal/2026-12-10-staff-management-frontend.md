# 2026-12-10 Staff Management 2.0 frontend

Codex owns `feat/staff-management-frontend`, checked out separately from the original repository. Claude Code owns the staff backend. Work began from `origin/main` at `6b783781cf3db09f48ad4cc96d0cd85a4399c7b5`. The original checkout was clean. The protocol was read from #601 at `fbbdddba9195eb50a3a0b54a36bf56c612f02352`.

| PR | Status at preflight | Head | Base |
| --- | --- | --- | --- |
| #597 | Open draft | `64b6cd8eb486ed26ac7a045a2fbe40d134be46f7` | `main` at `7913f9c915f345d5490efdcd13eff1d44400b9e4` |
| #598 | Open draft, stacked on #597 | `eddada8dc67c6a492c7eb8936b300677ab9ac9dd` | `claude/new-session-122v8p` at `64b6cd8eb486ed26ac7a045a2fbe40d134be46f7` |
| #599 | Open draft | `5c2e290962088d41f36da419b75ba4151be4b75a` | `main` at `6b783781cf3db09f48ad4cc96d0cd85a4399c7b5` |
| #601 | Open draft | `fbbdddba9195eb50a3a0b54a36bf56c612f02352` | `main` at `6b783781cf3db09f48ad4cc96d0cd85a4399c7b5` |

Changed paths were reviewed for overlap. The frontend claim is the staff route, its staff-specific components, browser coverage, and one additive registration in the existing web unsaved-work invariant test. The branch is based on main and has no stacked Git dependency. Staff v2 integration depends on the independently reviewed backend contract and implementation. Please coordinate any class-replacement, class transfer or academic settings edits with the #597/#598 owners. There are no frontend migrations or shared DTO changes.

## Frontend audit

| Surface | Existing behavior and findings |
| --- | --- |
| Directory and navigation | Staff is an admin workspace. The roster joins accepted accounts and pending invitations. The Active filter included inactive accounts, there was no pagination or staff-ID search, and profile and invitation management required separate navigation. CSV import, filtered export and print already worked. The roster API excludes the caller, so its totals describe the managed directory. |
| Invitations and Users settings | The staff invite form and Settings → Users support onboarding. The Users screen also reissues or revokes links. Reissuing invalidates the old link and returns the new token once. Preserve Settings as an existing entry point while making this available from a matching directory row. |
| Details and editing | A single page mixed passport photo, payroll identifiers, pay, library loans, teacher qualifications and class/subject assignments. Detail and edit searched only the first 200 teacher profiles even though the roster already contains each linked profile ID. Editing supports teacher records and does not edit an account's identity or access roles. |
| Roles and permissions | Account roles are displayable through the user list. There is no administrator endpoint on the audited baseline for changing an existing user's role, listing permitted changes or inspecting target effective permissions. Invitation role selection does not change an active account. |
| Classes and subjects | Subject assignment creation and removal already use the teacher-assignment API. Class-teacher appointments live on class arms and are administered in Academic settings. The existing detail view reverse-looks up appointments. V2 replacement review, temporary coverage and history need a backend contract. |
| Photo and sensitive records | Passport uploads and signed reads already exist. The photo flow serves staff ID cards. Salary, BVN capture/reveal and library data already have dedicated permission checks. Keep those components and their data boundaries. |
| Loading, empty and errors | Existing routes have loading and empty branches. Directory failures had no retry and auxiliary detail failures hid the entire profile. The original pages relied on the shared mobile stacking table and a long detail scroll. |
| Native staff companion | Reviewed staff tabs, native staff API modules and companion scope. Native supports approved day-to-day workflows, self profile and admin operational views. The approved companion scope explicitly keeps staff and role administration on the web. The existing Open the website handoff remains the native path. |

Finance 2.0 and the core workspaces establish the Type, spacing, restrained summaries, responsive action placement, styling tokens and mobile-width checks used here.

## UX plan and handover

1. **Rollout slice A.** Make the directory the entry point for finding a person and deciding what to do. Keep Add staff, bulk import and scoped export. Show active, inactive and pending as separate account outcomes. Use a staff profile header and sections for contact and photo, roles, appointments and employment. The profile edit route keeps the existing schema, server validation and confirmed-save toast.
2. **First contract slice.** Put Change role under Roles and access and in the row actions when the backend gives the individual capability. Show current grants, permitted target roles, primary and additional roles, the permission diff and any operational impact before confirmation. Keep current staff assignments visible and resolve required choices explicitly.
3. **Subsequent slices.** Add Security, Activity and a danger zone when each action or read is available. Keep access suspension distinct from employment termination. Offer filtered access to archived records. A sensitive dialog should render the backend review as returned, collect its requested inputs, and handle stale reviews by returning to preview. Confirmed mutations refresh staff and dependent views.
4. **Native qualification.** Staff management remains web-only under the approved companion scope. Reuse the existing device-gated handoff for native users. Any dedicated native management surface needs a new scope decision.

### Request to Claude Code

Please publish `docs/modules/staff-management-v2-api-contract.md` with a reachable revision and prioritise a testable **change existing staff role** slice. The frontend needs:

- A target-scoped detail or capability source and the actor-authorised choices, including a reason when an action is blocked. Clarify primary/additional roles, effective permissions, access implications, stale permissions and confidentiality of target data.
- Authoritative before/after impact and confirmation requirements for role changes. Clarify how explicit assignment decisions, owner safeguards, stale preview, reauthentication, retries, session invalidation and a confirmed mutation result are represented.
- Directory read fields and filter semantics for account versus employment, class/department and archived records. Include export policy and field-level exposure.
- The versioned requirements for verified identity changes, employment transitions, class and subject transfer/replacement, recovery and revocation, activity and safe deletion. Include reason/typed confirmation requirements, historical or payroll dependencies, structured field errors, concurrency behavior and eligible native scope.

The contract file was absent from fetched refs at preflight. Current production paths use the existing typed clients. No v2 routes or fixture mutations have been wired into production. The read-only Roles and access section is ready for the first contract-backed action. Full integrated acceptance and release qualification remain prerequisites for merge. The global handoff belongs to the designated integrator.

## Qualification

- API build passed. Prisma applied 222 baseline migrations and seeded the local test database. The API used the repository's restricted runtime role. The worktree used dedicated loopback PostgreSQL 17 with pgvector (55432), Redis 8 (36379), the API (4100) and web (3101). Docker could not register the Postgres image layer because its storage filled, so portable local packages provided the isolated stack. The school and staff data were fictional.
- Web typecheck, end-to-end typecheck and web lint passed. Web Vitest passed 732 tests across 95 files. Four native navigation, handoff and query-scope suites passed 283 tests.
- Focused Playwright passed 2/2 on Chromium against the real baseline API. It exercised search by email and staff ID, role/class/status filters, pagination, keyboard actions and focus return, profile creation and editing, validation, unsaved Cancel, role display, an unauthorised directory request, class-teacher visibility, subject-assignment add/remove, and invitation reissue and revocation.
- Browser checks covered 320, 360, 375, 390, 430, 768, 1024 and 1440px with no page overflow on the directory and profile. An earlier run exposed tablet overflow and the final run verified the fix. Five screenshots were captured and reviewed, then saved to the task workspace at `/workspace/staff-management-evidence`. The screenshots show fictional data and the development overlay.
- Real v2 role and permission changes, staff-initiated recovery on behalf of other accounts, lifecycle actions, session revocation, assignment replacement and history, activity, and impact-confirmed deletion await backend integration. Full-stack qualification of those workflows, on-device keyboard and screen-reader checks, and combined qualification with the academic and CBT branches remain open.

The maintainer should designate the integration owner and merge order after the API contract and backend review. Record the contract SHA and exact backend and frontend heads, run the two existing regression scenarios on the integrated candidate, then add real-backend scenarios for every newly enabled action. This frontend-only slice is reversible by a normal code revert and introduces no migration or environment changes.
