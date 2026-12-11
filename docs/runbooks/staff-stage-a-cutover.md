# Staff Management Stage A cutover and recovery

## Deployment order

1. Verify the approved integrated revisions, restore rehearsal, database targets, migration ledger and required CI results. Obtain release approval.
2. Fence web/API traffic and stop every application revision and relevant worker capable of consuming old permissions or minting staff sessions. Confirm the fence and drain active requests. Use the release controller's maintenance and recovery gates.
3. Apply the approved migration chain. Leave the fence in place if migrations, cache invalidation or application startup fail. Clear staff auth session cache entries in the verified Redis instance.
4. Start the matching application revision and workers. Confirm health, current/expired/revoked staff credentials, tenant isolation and key staff and academic workflows using approved smoke accounts before removing the fence.

## Recovery

Prefer forward recovery with the matching application revision and migration ledger intact. If startup fails, keep ingress fenced, inspect logs and migration state, correct the candidate and rerun readiness and authentication checks before reopening.

The resolver expires tombstoned sessions for legacy database reads. Older processes may still accept stale Redis entries and may create sessions without a credential epoch. A PostgreSQL column or resolver change does not make mixed-version traffic safe.

An emergency return to old code requires approval and a maintenance fence. Stop all old and new instances and staff/AI workers. Purge revoked sessions or invalidate all staff sessions under the approved procedure, clear affected authentication cache keys, and verify old and revoked credentials cannot authenticate. Start the compatible version, smoke-test newly issued credentials and tenant isolation, then clear the fence. Keep the applied migration ledger intact. Record the steps and results. Plain old-code rollback is prohibited.

## Background work

AI work revalidates role, active status and teaching scope before prompt inputs are read and before output is persisted. Calls that already left the process cannot be recalled when access changes. Such a call can consume budget. Its result is refused if the initiator lacks authority at the write check. Concurrent changes wholly within one check-to-use window are not an instantaneous cancellation guarantee.

## Release-controller check

For the first manifest carrying the session revocation migration, the controller
drains and stops the API and render worker under maintenance, then clears only
`session:*` and `session-revoked:*` in the deployment Redis before starting
the replacement API. The clearance record is tied to the manifest checksum.
A forward fix from an older serving manifest still performs the check when the
migration is already on the database ledger.

Use a designated test school and short-lived test channels. Provide the active
and revoked probe tokens as raw values in `staff-auth-active.token` and
`staff-auth-revoked.token` under the controller state directory. Both files
must be regular, owned by the controller account and mode 0600. The revoked
probe must correspond to a tombstone on an active test account. For a first
migration, use a dedicated teacher session from before cutover and the
authorised local API suspension/reactivation workflow after the new API is
ready under maintenance. The acceptance timeout is controlled by the existing
`RELEASE_ACCEPT_WINDOW`; allow an approved maintenance window for this setup.
Remove the probe files and revoke the remaining test session after verification.

The controller checks the loopback API for success with the active credential
and HTTP 401 with `INVALID_SESSION` for the revoked credential. A missing or
failed probe holds maintenance and requires the approved recovery path. The
controller suite uses real Redis, PostgreSQL and Caddy with an explicit
stand-in API response for the cutover case. The application smoke tests use the
real API and render worker.
