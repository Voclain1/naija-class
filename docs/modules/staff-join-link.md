# Module: Staff join link (self-onboarding)

## Purpose
A school admin creates ONE shareable link and sends it to all staff (e.g.
WhatsApp group). Each staff member opens it, submits their own details, and
waits. Nothing is created from a submission alone: an owner/admin reviews
the queue, chooses the role, and approves — approval issues the ordinary
staff invitation (email + copy link), and the person sets their password on
the existing invitation-accept page. This removes the admin having to
collect and type every staff email by hand (Win-Right, 2026-12-31).

## Minimum to ship
- Admin (owner/admin, `user.invite`): create/rotate the join link (rotating
  revokes the previous one), copy it, revoke it, see pending requests,
  approve with a chosen role, or reject.
- Public (link token is the authorization, throttled): see the school name,
  submit first/last name, email, phone, position (free text) + NDPR consent.
- Approval reuses `UsersService.invite` unchanged, so every existing gate
  applies (owner-only admin invites, appointment delegation ceiling,
  duplicate email/invitation refusals, invitation email + copy link).

## Out of scope
- Applicant choosing their own role/permissions (admin chooses at approval).
- Password creation on the join form (stays on invitation accept).
- Phone-only accounts / SMS codes; email remains the account identity.
- Parent/guardian self-onboarding (separate surface).

## Data model
- `staff_join_links`: school_id, token_hash (unique, SHA-256 only), label,
  created_by, expires_at (default 30 days, max 90), revoked_at.
- `staff_join_requests`: school_id, link_id, first/last name, email, phone,
  position, status PENDING/APPROVED/REJECTED, reviewed_by/at, invitation_id.
  One PENDING request per email per school (partial unique index).
- Both FORCE RLS by school_id. Token format `skj_<schoolId>_<256-bit>` —
  the school-id prefix is not secret; it resolves the tenant for the public
  routes so no SECURITY DEFINER function is added (parent-completion pattern).

## API endpoints
- POST /staff-join/links (owner/admin) — create/rotate, returns URL once.
- GET /staff-join/links (owner/admin) — link status, never the token.
- POST /staff-join/links/:id/revoke (owner/admin).
- GET /staff-join/requests?status=PENDING (owner/admin).
- POST /staff-join/requests/:id/approve {roleKey, appointmentRoleKeys?}
  (owner/admin) — issues invitation, returns its accept URL + email outcome.
- POST /staff-join/requests/:id/reject (owner/admin).
- GET /staff-join/:token (public, throttled) — school name + expiry.
- POST /staff-join/:token/submit (public, throttled) — creates PENDING request.

## UI screens
- Staff page: "Staff join link" panel (create/copy/rotate/revoke) + pending
  requests with role picker, Approve / Reject.
- /join/[token]: public form, school name first, plain words, success state
  says the school will review and email an invitation if approved.

## Acceptance criteria
1. One link works for many staff; each submission is its own request.
2. No account, role or invitation exists before admin approval.
3. Approving sends the normal invitation; accepting it creates the account
   with exactly the role the admin chose.
4. Rotating/revoking/expiring the link stops new submissions immediately.
5. Duplicate pending email, existing member email, and pending invitation
   email are refused with plain messages; pending queue is capped.
6. Cross-tenant: a link/request from school A is invisible to school B.
7. Every create/revoke/submit/approve/reject is audit-logged (email redacted).

## Risks
- Link leakage: anyone with the link can submit a request — mitigated by
  admin approval, expiry, rotation, throttling and the pending cap. The
  link grants no access by itself.
- Spam queue: cap + reject + rotate.
