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

## Stage A integration on PR #602

- Resumed from frontend foundation `c6adc2872815e26b15fab19e19869d349be839fa`. The feature PR remains based on `main` at `6b783781cf3db09f48ad4cc96d0cd85a4399c7b5`. The frontend uses the shared types from #603, so its Stage A commits build with that dependency present. Integration uses a detached worktree and cherry-picks only the frontend commits onto the exact backend head.
- Read the revision 1 document at `289f34bea063e7cb5ac8ecc3bb828eb6a65f1a4b`. Refreshed #603 to `b1d123da440fd77e320658ee46da5550c3963f30`. The shared DTO now declares revision 2 and adds outcome warnings and a changed legacy teacher-profile DELETE. The Markdown contract at that head still says revision 1. Frontend integration handles revision 2 warnings and keeps administrative email changes unavailable.
- Directory uses `GET /staff` across all server pages before combining pending invitations, class appointments, search, sorting, counts, CSV, Excel/PDF and print. Class filtering and filtered export are not in the server contract. Requested a class query and consistent server-side export or snapshot/cursor from Claude in PR #602. Until supported, export refuses incomplete directory reads. This approach reads the whole authorised roster and is best suited to school-sized directories.
- Staff detail and edits use `GET/PATCH /staff/:id`. Existing teacher profile creation, passport photo, invitation management, payroll and subject assignment actions retain approved API paths. The detail uses per-target capabilities for role edits, suspension, reactivation, session revocation and activity. Role changes use add/remove sets, reviewed permissions and academic impact, explicit RELEASE, reauthentication where required, and a fresh review for a stale preview. Confirmations retain the same key and request on an ambiguous failure.
- Direct browser confirmation is blocked at the tested backend head. Its CORS preflight returns `Content-Type,Authorization,X-CBT-Signature` and omits `Idempotency-Key`. The web preview proxy also omits that header when forwarding. PR #602 asks for both changes and for a synchronised revision 2 contract. The isolated Playwright topology uses a loopback-only, same-origin relay for HTTP transport. The relay forwards requests to the real API and supplies the test origin for same-origin reads. This qualifies the workflows over local HTTP. Cross-origin confirmation and preview-proxy forwarding remain open.
- Staff management remains web-based. Native sign-in uses its existing device-scoped credentials. The authorisation test runs the real mobile login API and checks the same token before and after role changes and revocation. Existing app code refreshes staff roles at sign-in and device unlock and clears the session on API unauthorised responses. Device UI qualification is separate.

### Stage A qualification candidate

The tested frontend code head is `f653c37db30e653030e59a7f8338e9abcb2e115b` and the backend is `b1d123da440fd77e320658ee46da5550c3963f30`. The detached integration tree is `fa9a8ca679c3b9c694013bf775efc162a1364bda`. The journal follow-up is documentation only.

At the refresh, #597 remained an open draft at `64b6cd8eb486ed26ac7a045a2fbe40d134be46f7`, #598 an open stacked draft at `40f1d5996096ff7e5e56af9d6f1151e45d330f74`, #599 an open draft at `00177a4ed644132798a459d3574d3d422046fa4b`, and the protocol #601 an open draft at `fbbdddba9195eb50a3a0b54a36bf56c612f02352`. Stage A makes no changes to those workstreams. Combined academic and CBT qualification remains open.

- PostgreSQL server **18.7**, with pgvector and 223 applied migrations, used a restricted `app_user` runtime role. Redis 8.0.2, web, API and the test relay ran on dedicated local resources. Test data was fictional. The API build, production-mode web build with lint and type checking, and the Playwright package typecheck passed.
- `playwright test staff-management-stage-a.spec.ts staff-management-workspace.spec.ts` passed **4/4 in 26.7s** with the built frontend and real API. It covered role and permission review, multiple roles, a concurrent role change invalidating a preview, replay after a lost confirmation response, explicit academic RELEASE, reauthentication failure and recovery, protected owners, unauthorised requests, suspension/reactivation, revocation of web and native-issued credentials, identity/employment edits, invitations, teacher profiles, assignment regression, directory export past the first API page, and activity pagination.
- Chromium verified the directory, profile and role review at 320, 360, 375, 390, 430, 768, 1024 and 1440 pixels. Integrated desktop and mobile screenshots were reviewed. Evidence is in `/workspace/staff-management-evidence/stage-a`.
- Web Vitest passed **732/732**, focused native regression tests passed **283/283**, and the existing staff API suites passed **124/124** against PostgreSQL 18. These results cover the cited integration tree. Direct cross-origin confirmation, cloud preview forwarding, native device UI checks and combined release qualification remain open.

## Muse handoff and supported browser transport

The parallel development protocol is now on main at `facb8782` (#601). Since the previous base, main changed only the protocol, development instructions and PR template. Muse owns #603 and its API CORS, migration and session changes. Codex owns the allowlist and tests for the Next.js preview proxy in #602. The proxy forwards `Idempotency-Key` only on staff role, suspension, reactivation and session-revocation confirmations. The existing same-origin write check and session-cookie authentication remain in force.

The revision 2 Markdown contract and shared types now agree at backend head `2ddda7b26d5f358af541e282dfb01de0456131aa`. API preflight returned 204 and explicitly allowed `Idempotency-Key`. Administrative email editing and Stage B/C actions remain unavailable.

Both PRs remain independently reviewable. Qualification uses a detached integration tree with the original frontend commits cherry-picked onto the precise backend head. This supplies the real shared DTOs without copying them or changing CI. The main-based frontend draft still requires #603 before standalone CI can pass. A backend-targeted PR would also fall outside the current CI base-branch trigger. After separately approved backend integration, refresh #602 against main and run the standard CI gate before review.

Muse subsequently published `8c68baa85bcfba0633696cf54578e17b9e1ae740`, which refactors the actual CORS configuration, tests idempotency transport and corrects the archived-staff edit capability. The final integration candidate uses this backend plus frontend code `d3ae3988b7e37b18776a490cd4750cbbd2115aa6`, producing detached head `c07e3e3509dd77cf30274631f17f8d896e3a78a6`. Both transports were rerun because the final backend changed code. The two upstream code trees were compared against the integrated checkout.

The preview browser suite runs with `VERCEL_ENV=preview` on the web server and `E2E_STAFF_PREVIEW_PROXY=1` in Playwright. The request interceptor discards the browser response after a real confirmation commits. The next browser request goes through the actual preview handler and must receive `replayed: true` from the backend. The legacy DELETE check runs through the selected browser transport and verifies that the profile is retained and the target's native session answers `USER_INACTIVE`.

The Muse transport-only candidate on PostgreSQL 18.7 passed 4/4 Chromium scenarios over direct CORS and 4/4 through the running Next.js preview handler. The web suite passed 738/738, including 11 preview-route tests. The exact backend staff suites passed 134/134. The full release assignment supersedes this checkpoint for combined qualification.

## Final qualification candidate

Stage A retains the scoped preview proxy forwarding rule and owner-only controls for creating and resending administrator invitations. The browser suite now exercises both owner and administrator UI and API paths. Administrative email editing and future lifecycle actions remain unavailable.

Backend #603 owns the shared Stage A DTOs. The frontend PR remains independently reviewable against main, and full CI runs against the temporary `integration/staff-management-v2` branch with #603 included. Standalone compilation against main requires the backend DTOs first. The component manifest and executed evidence are recorded with the qualification candidate.
