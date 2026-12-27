# 2026-12-28 — Level names place students; arms are extras

## Audit (Win-Right import preview 0/722)
Default arms were seeded months ago (level + "A", code `<level>-a`) and a
custom level creates one too. Win-Right's levels were renamed to the
school's words (Basic 1, JS 1, SS 1…) but renaming a level does not rename
its arm, and the import rows named the LEVEL — the resolver only matched
arm names exactly, so every row failed "classArm not found". The Class
Arms page also blanked for support: it loaded staff (`user.read`, which
support deliberately lacks) in the same Promise.all, so Add looked
disabled. Subjects/subjects-by-class tabs were visible to support with
read permissions but no allowlisted routes.

## Change
- One resolver (`common/academic/default-arm.ts`): an arm name picks that
  arm (extras like SS1 Gold); a level name/code — Basic/Primary, JS/JSS,
  SS/SSS, spacing-insensitive — resolves to the level's default arm,
  created at commit if the level has none. Used by import validate +
  commit, single add, bulk add and reviewed intake (placement accepts
  `classLevelId` as well as `classArmId`).
- Mapping no longer rejects a school with no arms; only no levels.
- Migration backfills a default arm for every armless level, all schools.
- Support: subjects/class-subjects setup routes + permissions; class-arms
  and subjects-by-class pages tolerate optional lookups support cannot
  read; Settings hub shows support only setup cards.

## Tests
Resolver unit spec (Win-Right shape); import e2e level-name and
armless-level cases; support scope spec. CI on the draft PR is the gate.
