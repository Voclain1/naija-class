# Core workspace reconciliation

Base `f23d7b0243c5b8ec26f2a6409458692b877115d6`. Design review source [#541](https://github.com/Voclain1/naija-class/pull/541) at `ebb4c42c447f057b4172abefa42e466c38daecad`.

| Area | Selected design changes | Workflows preserved |
|---|---|---|
| Admissions | Standard workspace heading and bounded width | Application states, admissions detail, data export and decisions. |
| Students | Standard heading and wrapping roster actions | Search, filtering, export, print, photos, adding students and reviewing proposed corrections. |
| Class placement | Standard heading and responsive period fields | Existing current term, class roster, edit and promotion workflows. |
| Class levels and arms | Consistent headings, visible existing add actions and bounded page layouts | Active class selection, table actions, capacity and class-teacher settings, confirmation and eligibility. |
| Daily attendance | Bounded class/date grid and prominent term summary link | Teacher and manager scope, status selection, save, unsaved-change reminders and navigation protection. |
| My classes | Responsive cards with keyboard focus and wrapping subject labels | Existing teacher-scope data and links to class rosters. |
| Finance and Staff | Their own post-#541 interfaces stay in charge | No file edits in either area. |

The current academic navigation already exposes Class Levels and Class Arms. This branch avoids duplicating it or adding role-dependent links. It uses the existing page header through an opt-in core wrapper. Global styles, shared components, server contracts, permission handling and CI configuration stay outside the diff.

Run the fictional local replay with the core staff app on loopback port 53002. It intercepts read responses and rejects writes.

```sh
python3 docs/reviews/core-workspace/check.py /tmp/core-after
```

Run with `--before` against the exact baseline presentation. Keep #541 open until its useful core work is accepted here. Its legacy Staff and Finance changes should be superseded by the separately reviewed implementations.
