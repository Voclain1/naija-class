import type { Metadata } from "next";
import { PaymentReturn } from "./payment-return";

// Paystack sends the payer back here after an online payment started from a
// public payment link. The same page serves the school-domain parent path
// (/parents/pay/return) through the existing middleware rewrite; a bare
// /pay/return on a school's address is redirected to its /parents form.
// No token or proof of payment ever arrives in this URL: status is resumed
// exclusively from the same-tab session pairing + the scoped verify endpoint.
export const metadata: Metadata = {
  title: "Payment status | SchoolKit",
  robots: { index: false, follow: false },
  referrer: "no-referrer",
};

export default function PaymentReturnPage() {
  return <PaymentReturn />;
}
