import * as Crypto from "expo-crypto";
import * as WebBrowser from "expo-web-browser";
import { APP_PAYMENT_RETURN_URL } from "@school-kit/types";

import { ApiError } from "../api/client";
import { initiatePayment, verifyPayment } from "../api/portal";
import { guardianCheckoutRecovery } from "./method-selection";
import { pollPaymentOutcome, type CheckoutOutcome } from "./poll";

// Guardian checkout, mobile edition.
//
// HOW THE PARENT GETS BACK TO THE APP (2026-10-07, docs/deferred.md item 2)
//
// initiatePayment asks the API for returnTo "app". Paystack's callback is then
// the portal page /payments/callback/app, which immediately redirects to
// APP_PAYMENT_RETURN_URL (schoolkit://payments/callback). openAuthSessionAsync
// watches for exactly that address and closes the in-app browser when it
// appears, so the parent lands back in the app instead of on a web page they
// have to close by hand. (The portal's own checkout keeps its web callback.)
//
// The callback is a fixed choice made on the server, never a URL the app
// supplies: a client-chosen redirect on a money endpoint would let anyone aim
// a paying parent at a page of their choosing.
//
// Crucially, the return is still not proof of payment. Whatever the browser
// does (redirects back, is closed early, or the parent abandons checkout),
// the outcome comes from polling the API afterwards. See poll.ts.

// One requestId per click intent, retained across retries (lost response,
// ambiguous initiation, pending recovery) so the server replays/resumes the
// same attempt. Cleared only on a terminal outcome or a definitive server
// rejection — never merely because the browser closed.
const intents = new Map<string, string>();

export async function runCheckout(
  studentId: string,
  invoiceId: string,
  installmentId?: string,
): Promise<CheckoutOutcome> {
  const intentKey = `${studentId}:${invoiceId}:${installmentId ?? "whole"}`;
  let requestId = intents.get(intentKey);
  if (!requestId) {
    requestId = Crypto.randomUUID();
    intents.set(intentKey, requestId);
  }
  let init;
  try {
    init = await initiatePayment(studentId, invoiceId, installmentId, requestId);
  } catch (error) {
    // Pending-attempt recovery: an earlier attempt already exists. Verify
    // it before offering any new attempt; do not open a second checkout.
    const recovery = guardianCheckoutRecovery(error);
    if (recovery) {
      const outcome = await pollPaymentOutcome(recovery.reference, verifyPayment);
      if (outcome.kind === "succeeded" || outcome.kind === "failed") {
        intents.delete(intentKey);
      }
      return outcome;
    }
    // Definitive rejection (stale balance, already paid): next tap is a
    // new intent. Network/unknown errors keep the intent for replay.
    if (error instanceof ApiError) intents.delete(intentKey);
    throw error;
  }

  // Resolves when the browser reaches APP_PAYMENT_RETURN_URL ("success" in
  // expo's terms, which only means the redirect happened) or when the parent
  // dismisses it. Both mean "checkout is over, ask the server".
  await WebBrowser.openAuthSessionAsync(init.authorizationUrl, APP_PAYMENT_RETURN_URL, {
    // Match the app chrome so the handoff does not look like leaving for a
    // different product.
    toolbarColor: "#0E5C43",
    controlsColor: "#F7F5EF",
  });

  const outcome = await pollPaymentOutcome(init.reference, verifyPayment);
  if (outcome.kind === "succeeded" || outcome.kind === "failed") {
    intents.delete(intentKey);
  }
  return outcome;
}
