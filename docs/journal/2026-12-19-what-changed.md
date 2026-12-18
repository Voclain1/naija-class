# 2026-12-19 — What changed page (draft, content pending owner approval)

## Today's outcome

Implement the signed-in "What changed" page as a draft PR for the owner's
review of the exact content. No merge, no deploy: merging is what would
publish the entries, so the owner's approval of the wording comes first.

## Decisions

- Base: `main` `3aeefff9` (merge of PR #646). Branch `feat/what-changed`.
  Parallel tracks own staff-attendance and Smart Attendance files; this
  branch touches none of them. Shared files touched, claimed here:
  `apps/web/src/middleware.ts` (+ spec), `components/admin/nav-items.ts`
  (+ spec) and `components/admin/topbar.tsx` — small additive entries only.
  No schema, migration, API, permission or lockfile change.
- Route `/what-changed` outside `(admin)`/`(teacher)`, like `/help`, so
  every signed-in role reads the same page. Gate: middleware matcher +
  `RequireAuth` with no role restriction. A school still in onboarding is
  sent to finish setup first, as everywhere else.
- Noindex three ways: page metadata, `X-Robots-Tag` header from
  middleware (including on the signed-out redirect), existing robots.txt
  disallow. No sitemap contains it.
- Content is exactly the owner's 18 December 2026 draft list (4 New,
  6 Improved, 2 Fixed), in `apps/web/src/lib/what-changed.ts`. Held back,
  per the draft: parent-portal attendance/summary/nav, delegated staff
  queues, student app pilot — each needs merge + deploy + approval before
  it is announced. Internal items excluded.
- Discovery: sidebar item (no permission/module), Help-menu item in the
  shared topbar (teacher shell included), ⌘K via the same nav list.
- `docs/onboarding-guide.md` deliberately untouched: it is the
  getting-started guide, and this page announces changes rather than
  changing how setup works. Flagged in the PR for the owner to overrule.

## Tests

- `apps/web/src/lib/what-changed.spec.ts` — content rules, start date,
  held-back/internal exclusions, noindex metadata.
- `apps/web/src/middleware.spec.ts` — matcher, signed-out redirect with
  destination + header, signed-in pass-through with header, no header
  elsewhere.
- `nav-items.spec.ts` — item live, ungated. `nav-groups.spec.ts` — item
  stands alone outside the menu families, like My profile.
- `e2e/tests/what-changed.spec.ts` — signed-in read, noindex meta +
  header, signed-out redirect + header.
- Local full test/typecheck not run (partial snapshot, not a checkout);
  CI on the PR head is the gate. Result recorded in the PR body.

## Tomorrow's first task

Owner reviews the exact entry list in the PR; on approval, merge and
deploy in the usual sequence, then verify the live page signed-in and
signed-out.
