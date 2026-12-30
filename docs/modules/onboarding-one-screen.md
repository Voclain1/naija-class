# One-screen start

2026-12-30. Replaces the 5-step onboarding wizard as the path a new owner
walks. Audit: 200+ registered schools, 160+ stuck before students reached
classes; the wizard asked for deferrable work (logo, invites, a second NDPR
consent) before first value.

## The screen (`/onboarding`)

- School name + phone, prefilled from signup, editable inline.
- "Which classes do you run?" — grouped chips: Crèche · Nursery
  (Reception, KG 1, KG 2) · Primary 1–6 · JSS 1–3 · SSS 1–3. Nursery +
  Primary start ticked. Ticked groups' seeded levels switch on, unticked
  seeded levels switch off; custom/renamed levels are never touched.
- Term dates as one line (suggested calendar), with **Change** opening the
  full date form. Untouched, the server's suggested calendar stands.
- One button: **Start adding students** → `/students/intake`.

Not on the screen: logo, motto, address, admin invites (Settings + setup
checklist own them, after first value), and NDPR re-consent. Consent is
captured exactly once, at signup; the checkbox appears only for a school
whose consent was never captured, and the API requires it then.

The setup call is a card on the dashboard checklist
(`/welcome?book=1`), never a gate: no redirect sends a new owner there.

## API

`POST /schools/me/onboarding/start` (owner-only, school still ONBOARDING,
any old wizard step — mid-wizard schools finish here). One transaction:
name/phone saved, seeded levels ensured + toggled by group, default arms
ensured for switched-on levels, calendar created (kept if one already
exists), status ACTIVE, `onboardingStep` 5, audit `onboarding.complete`
with `via: "one-screen-start"`.

The old `POST /schools/me/onboarding/1..5` endpoints stay for in-flight
clients; `/onboarding/1..5` pages redirect to `/onboarding`.

## Not in this change

Auto-enrol on student add/import, the 3-step checklist, slim menu,
payroll account number, stuck-school rescue. Each is its own preview.
