# Direct Bank Transfer v1.2 frontend

Issue #582 and draft PR #584 consume the API contract from backend issue #581
and draft PR #583. The guardian portal and native app use the same payment
options and receipt data. The finance work is confined to pending verification,
student balances, and bank credit confirmation. Public Paystack handoff and
existing finance totals continue through their existing APIs.

The browser fixtures use fictional school data. The integrated Playwright
suite exercises the server-authorized checkout and receipt paths, and the
native tests check private PDF sharing and cleanup.
