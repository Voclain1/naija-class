import { z } from "zod";

// Body of POST /portal/students/:id/invoices/:invoiceId/pay (2026-10-07).
//
// `returnTo` picks where Paystack sends the browser after checkout, from a
// FIXED list. It is never a URL: a client-supplied callback on a money
// endpoint would let anyone aim a paying parent at a page of their choosing.
//   - "portal" (default): the portal's own callback page, which polls.
//   - "app": a portal page that hands straight back to the School Kit app
//     (schoolkit://payments/callback), which then polls. Without it, a parent
//     paying in the app finishes inside the in-app browser and has to close it.
//   - "school": the same callback page at the school's own address
//     (<code>.schoolkit.ng/parents/payments/callback), for a parent paying
//     there, whose sign-in lives on that address only
//     (docs/modules/school-hosted-apps.md). Falls back to "portal" while
//     school addresses are not live.
export const PORTAL_PAY_RETURN_TO = ["portal", "app", "school"] as const;
export type PortalPayReturnTo = (typeof PORTAL_PAY_RETURN_TO)[number];

// No body at all (the portal, and app builds from before this field) means
// the default, so every existing caller keeps working unchanged.
export const portalPaySchema = z.preprocess(
  (v) => v ?? {},
  z.object({ returnTo: z.enum(PORTAL_PAY_RETURN_TO).default("portal"), installmentId: z.string().uuid().optional(), requestId: z.string().uuid().optional() }).strict(),
);
export type PortalPayInput = { returnTo?: PortalPayReturnTo; installmentId?: string; requestId?: string };

/** Where the app listens for the end of checkout. Must match app.json's scheme. */
export const APP_PAYMENT_RETURN_URL = "schoolkit://payments/callback";

// Body of POST /portal/students/:id/wallet/top-up — a parent adds any
// amount to the student's wallet (docs/modules/student-credit.md). The
// amount is the parent's choice, so unlike invoice checkout it IS accepted
// from the client, bounded to whole kobo the ledger can hold. Minimum
// ₦1 (100 kobo): below that Paystack will not take the charge. The server
// still decides whether the wallet is on for the school and whether
// Paystack is enabled; the client amount never implies either.
export const WALLET_TOP_UP_MIN_KOBO = 100;
export const WALLET_TOP_UP_MAX_KOBO = 2_147_483_647;
export const portalWalletTopUpSchema = z.object({
  amountKobo: z.number().int().min(WALLET_TOP_UP_MIN_KOBO).max(WALLET_TOP_UP_MAX_KOBO),
  returnTo: z.enum(PORTAL_PAY_RETURN_TO).default("portal"),
  requestId: z.string().uuid().optional(),
}).strict();
export type PortalWalletTopUpInput = z.infer<typeof portalWalletTopUpSchema>;
