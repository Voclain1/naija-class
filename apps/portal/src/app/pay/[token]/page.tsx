import type { Metadata } from "next";
import { PublicPayment } from "./public-payment";

export const metadata: Metadata = {
  title: "School payment | SchoolKit",
  robots: { index: false, follow: false },
  referrer: "no-referrer",
};

export default async function PublicPaymentPage({ params }: { params: Promise<{ token: string }> }) {
  const { token } = await params;
  return <PublicPayment token={token} />;
}
