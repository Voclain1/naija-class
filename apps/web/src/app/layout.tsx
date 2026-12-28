import { DM_Sans } from "next/font/google";
import type { Metadata, Viewport } from "next";
import type { ReactNode } from "react";

import { withBasePath } from "@/lib/base-path";
import { Providers } from "@/lib/providers";

import "./globals.css";
import "@school-kit/ui/surfaces.css";

// One sans family across body, headings and figures. Self-hosted by Next;
// no runtime font request. See docs/modules/app-visual-refresh.md.
const dmSans = DM_Sans({
  subsets: ["latin"],
  variable: "--font-dm-sans",
  display: "swap",
});

export const metadata: Metadata = {
  title: "SchoolKit",
  // Shown in search results and link previews, so it is marketing copy, not a
  // system description. Was "Multi-tenant school management for Nigerian
  // private schools." until 2026-08-09 — "multi-tenant" is an architecture
  // term no school owner searches for or understands.
  description:
    "Student records, fees, attendance and report cards for Nigerian private schools — in one place.",
  // The staff app is a signed-in product, not a search surface: every page
  // is noindex, and robots.ts disallows the whole host. Until 2026-11-28
  // (SEO Sprint 1) the app host had neither — its /robots.txt redirected to
  // a 404 and its pages carried no robots metadata at all, so sign-in and
  // sign-up pages were left to be indexed on their own. The portal and CBT
  // apps already set the same policy in their layouts.
  robots: { index: false, follow: false },
  // Installable PWA (components/pwa/install-app.tsx): manifest scope and
  // start_url are /staff/, matching the base path.
  manifest: withBasePath("/manifest.webmanifest"),
  appleWebApp: { capable: true, title: "SchoolKit", statusBarStyle: "default" },
  icons: {
    icon: [
      { url: withBasePath("/brand/schoolkit-favicon-32.png"), sizes: "32x32", type: "image/png" },
      { url: withBasePath("/brand/schoolkit-favicon-64.png"), sizes: "64x64", type: "image/png" },
      { url: withBasePath("/brand/schoolkit-favicon-128.png"), sizes: "128x128", type: "image/png" },
      { url: withBasePath("/brand/schoolkit-favicon-256.png"), sizes: "256x256", type: "image/png" },
    ],
    shortcut: withBasePath("/brand/schoolkit-favicon-32.png"),
    apple: withBasePath("/brand/schoolkit-favicon-256.png"),
  },
};

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en" suppressHydrationWarning>
      <body
        className={`${dmSans.variable} schoolkit-surface min-h-screen bg-background font-sans`}
      >
        <Providers>{children}</Providers>
      </body>
    </html>
  );
}

export const viewport: Viewport = { themeColor: "#0E5C43" };
