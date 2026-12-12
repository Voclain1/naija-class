# Core workspace completion

Owner: Codex. Branch: feat/core-workspace-completion. Base: f23d7b0243c5b8ec26f2a6409458692b877115d6.
Design source: #541 at ebb4c42c447f057b4172abefa42e466c38daecad. Finance #607 qualified independently. There is no stacked merge dependency.
Scope: admissions, students, class placement, class arms, class levels, teacher classes and daily attendance. Keep Finance, Staff Management, global CSS, shared primitives and APIs outside the diff. No migrations, role changes, or contract changes.
Qualification: separate loopback staff app, Chromium and fictional fixtures.
