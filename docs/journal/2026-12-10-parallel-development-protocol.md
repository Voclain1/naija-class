# 2026-12-10 — Parallel development coordination

Maintainer approved establishing a permanent coordination protocol for concurrent academic configuration, CBT durability and proposed staff management workstreams.

- Base inspected: main at 6b783781cf3db09f48ad4cc96d0cd85a4399c7b5.
- Scope: documentation and PR evidence template only; no feature code, migrations, CI workflow or production changes.
- Policy: docs/development/parallel-development-protocol.md; mandatory entry points in AGENTS.md and CLAUDE.md.
- Existing work: academic #597 -> #598 and CBT #599 were inspected before drafting the protocol. Existing feature branches remain untouched. Current main CI PR base filters need attention when qualifying stacked branches; missing checks are not evidence of success.
- Adoption: review the policy PR, then brief existing sessions and incorporate the merged policy into their assigned branches. Maintain scoped handoffs rather than concurrent writes to the global handoff file.
- Validation: repository diff and file-link review; application checks are left to the existing CI process. This journal does not imply any feature qualification, new branch protection, production release or merge authorization.
