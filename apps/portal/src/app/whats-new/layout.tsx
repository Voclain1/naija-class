import type { Metadata } from "next";
import type { ReactNode } from "react";

// Parent "What's new" — signed-in families only in practice (linked from the
// parent home), and kept out of search engines.
export const metadata: Metadata = {
  title: "What's new — SchoolKit",
  description: "New features and important fixes for parents, in plain words.",
  robots: { index: false, follow: false },
};

export default function WhatsNewLayout({ children }: { children: ReactNode }) {
  return <>{children}</>;
}
