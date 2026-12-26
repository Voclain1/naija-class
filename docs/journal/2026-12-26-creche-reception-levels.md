# 2026-12-26 — Creche + Reception class levels

## Audit
Defaults seeded KG 1 → SSS 3 (14). No Creche, Reception or Nursery-named
level; stages NURSERY/KG/PRIMARY/JSS/SSS exist, and Settings → Academic →
Class Levels could add Crèche manually (stage Nursery, order 0) — so it was
possible, just not present by default, which blocked guided setup for
schools running Creche/Nursery (ABEM, Win-Right).

## Change
- Seed is now 16: Crèche (NURSERY, 0), Reception (NURSERY, 1), KG 1–2,
  Primary 1–6, JSS 1–3, SSS 1–3, each with its default arm.
- Mapping: Creche → Reception → KG 1 → KG 2 → Primary 1. Pre-nursery /
  Nursery 1 / Nursery 2 schools rename Reception / KG 1 / KG 2.
- Migration `20270405120000_creche_reception_levels` backfills existing
  schools under each school's GUC, preserves relative order (+2 shift),
  never duplicates a hand-made Crèche/Reception, adds default arms.
- Schools not running them deactivate in Settings.

## Tests
Class-levels service spec updated to 16 seeded levels/arms; custom-level
test now uses A-Levels (Crèche is seeded). CI on the draft PR is the gate.
