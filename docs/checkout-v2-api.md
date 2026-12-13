# Checkout 2.0 backend contract

## Issuing and revoking a share link

Use the existing staff `POST /api/v1/finance/invoices/:invoiceId/public-links` with `{ installmentId?, validityDays? }`. The token-bearing URL is returned once. Existing list and revoke endpoints remain authoritative. The owner, administrator or bursar role and the staff endpoint's existing permission gate are required. Creation is provider-neutral. Schools can issue links before setting up a method. A link always targets one invoice and optionally one instalment. A balance covering more than one invoice never acquires an unrelated link.

The legacy invoice and instalment creation endpoints return the compatible `state: "LIVE"` envelope with a SchoolKit URL and no `requestCode`. A subsequent GET cannot recover a token. Old GET/archive endpoints still manage previously issued provider requests. Treat these as legacy-only after upgrading the client. Use the canonical public-link list and explicit revoke ID for new links. A share link can be reissued with a new token when a prior URL is lost. There is no bulk replacement.

## Opening and choosing a method

`GET /api/v1/public/pay/:token` is credentialed by the capability alone and uses `Cache-Control: no-store`. It returns server-calculated `targets[].payableKobo` even for online-only schools. `methods.paystack.available` advertises school opt-in, routing and configured credentials on a payable target. `startsOnDemand: true` means the client must explicitly initiate online payment. The transitional `url` field remains null. Existing bank-transfer checkout, proof, status and receipt URLs remain in effect. Show a contact-school state if neither method is available.

## Online endpoints

| Endpoint relative to `/api/v1/public/pay/:token` | Contract |
|---|---|
| `POST /online` | `{ requestId: UUID, installmentId?: UUID, amountKobo?: integer, returnOrigin?: string }`. Omit amount to pay the selected target's current outstanding balance. Omit installmentId to use the link's locked instalment or the whole invoice. Returns `PublicOnlinePaymentDto`. |
| `POST /online/:attemptId/verify` | Fresh provider verification for a pending attempt. No callback parameter is accepted as evidence. Returns `PublicOnlinePaymentDto` with no redirect URL. |
| `GET /online/:attemptId/receipt.pdf` | Streams the existing receipt PDF for this capability's successful, positively allocated payment. Retry verification if receipt is still being generated. |

The response contains `attemptId`, `status` (PENDING, SUCCESS, FAILED, REVERSED), `amountKobo`, `allocatedKobo`, `receiptAvailable` and a nullable `authorizationUrl`. Only use the redirect returned from the explicit initiation. The redirect is restricted to HTTPS Paystack Checkout. Open in the same tab. Expired or revoked capabilities return 410 and unknown or other-link attempts return 404. Invalid payloads return 400. A stale balance, disabled method, conflicting replay, another pending attempt or invalid return origin returns 409.

The client provides `window.location.origin` as `returnOrigin`. The API matches only the canonical portal origin or this school's configured parent-site origin, derives the full callback itself and sends no capability credential to Paystack. Before redirecting, keep the pair of token and attempt ID in same-tab session memory backed by sessionStorage for the return, then clear it after the user finishes. The frontend must implement `/pay/return` (including the school-domain parent path) and resume exclusively via the scoped verify endpoint. Never use Paystack callback query parameters as proof, and never keep the pairing in analytics, logs or long-lived storage. A direct callback without the same-tab state can ask the payer to reopen the original link.

Use one request ID for the same action, including timeout/reload retry. A pending attempt with an omitted redirect means initialization is in flight or uncertain. A replay cannot call the provider again. It may return the redirect if it has since committed. Poll scoped verification with backoff. A new request is blocked during the existing 30-minute online-payment exclusion window. After this window any new attempt must be an explicit payer action after checking status. Already-issued provider checkouts can still complete, so invoice allocations remain capped with surplus reconciled. An attempt already sent to the provider remains reconcilable after the public capability expires or is revoked. Clearing the link never deletes the payment or means externally collected funds may be ignored.

## Producer and consumer audit

- Staff public-link create/list/revoke is the canonical SchoolKit contract. Old invoice and instalment create methods mint the same capability. Old debtor, invoice, instalment and native clients should move to canonical issuance and explicit ID revocation in the client PR. No backend-generated new Paystack Payment Request remains.
- Email campaigns mint one short-lived link at dispatch only when requested, one invoice covers the displayed balance and at least one method is configured. Preview and queued data carry no capability token. A stale or combined balance does not get an unrelated URL. Existing direct reminder sends that carried no links continue without a link.
- Fee WhatsApp buttons require newly approved Meta templates targeting the configured SchoolKit portal `/pay/{{1}}` URL. Legacy Paystack button templates fail review. Tokens are issued after provider template validation and the existing recipient/spending gates, immediately before dispatch. No messaging capability is enabled by this change. Unknown sends retain the existing no-automatic-retry policy.
- PDF invoices, receipts and SMS/push paths do not mint new provider URLs. Manual sharing of existing provider URLs remains a legacy-client behavior until the coordinated client release. Existing copies of a Paystack-hosted URL cannot be redirected to SchoolKit.
- Guardian portal and native invoices already have authenticated payment endpoints. Those flows remain separate from the public capability. Existing legacy payment-request webhooks, manual recovery and archival sweeping stay in service.

## Migration and release sequencing

Apply `20270303120000_public_checkout_attempts` first. It adds three nullable columns to the existing RLS-protected payments table, with no backfill. Capability binding uses the payment ID, link ID, tenant, student and invoice together. Keep the schema and payment rows during an application fallback. Both the backend and client must be qualified together before production because old checkout UI has no on-demand Paystack button and cannot handle the new return route. Restore neither a database snapshot nor the legacy creation endpoint to undo a release with intervening payments. Keep the settlement engine enabled for every already-reserved provider reference and reconcile any late verified funds.

Build a read-only inventory of currently live/unarchived provider requests, pending payments and exceptions by school and target before a cutover. Prioritize replacing links on cancelled or materially changed balances through the established operator procedure, with separate approval for any legacy provider archival. Keep legacy webhook verification and reconciliation running throughout the transition.

## Guardian checkout integration review

The existing authenticated guardian `POST /api/v1/portal/students/:id/invoices/:invoiceId/pay` accepts an optional `requestId` UUID alongside `returnTo` and `installmentId`. Keep one UUID for one click intent, retain it on retry, and leave the target and return mode unchanged. Callers omitting the field can still initiate a payment and receive the existing successful response. The guardian route charges the current full outstanding amount for its selected target. Public checkout continues to accept a bounded explicit partial amount.

A successful replay returns the original redirect, reference and payment ID while current balance and routing still permit it. `409 GUARDIAN_CHECKOUT_RECOVER` includes `error.details.reference` and `error.details.paymentId`. Use authenticated `GET /api/v1/portal/payments/:reference` to verify that attempt before offering a new attempt. Keep the request ID if the browser lost the initial response. Initialization accepts only the existing portal, school or app callback modes. Forward the request ID from the portal proxy and native client. For public checkout, continue using the separate token-scoped return flow.

Authenticated verification reports `installmentId` and the coarse `receiptStatus` when available. Offer the existing scoped guardian PDF download when the status is `ISSUED`. Receipt generation and queued retries continue independently of settlement. A received payment with zero allocation remains a reconciliation item. Earlier checkout references remain independently verifiable after a lost initialization response. Replays and provider notifications still post through the existing capped allocation engine.

| Review item | Disposition |
|---|---|
| Guardian duplicate clicks and ambiguous initialization | Release-blocking. A reference must exist before the provider call, and the same guardian request must resume its existing attempt. Server changes and regression coverage in #614. The client must forward a stable request ID and use the recovery path. |
| Public checkout recovery and integrity | Existing capability binding and invoice lock cover retries, expired authorization, late capture and split allocations. Independent provider verification remains required. |
| Receipt pending versus available | Additive coarse status. Existing receipt download authorization and asynchronous recovery remain authoritative. No receipt URL or storage key is part of the guardian payload. |
| Callback routing | The public route validates a configured origin. Guardian callback modes are server-selected. The failed qualification run's nullable callback reference was a frontend compile blocker. Frontend ownership remains with Muse. |
| Instalment targets | Both scopes revalidate the target and the remaining balance under the invoice lock. The authenticated flow retains full-target payment. Authenticated arbitrary partial amounts are deferred. |
| Cross-device or storage-cleared automatic return | Deferred. An unauthenticated callback without the same-tab capability state must ask the payer to reopen the original link. |
